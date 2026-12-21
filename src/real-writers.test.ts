import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checkEntryBinding, checkEntryPaths } from './approval-guard.js';
import { approve } from './approve.js';
import { DEFAULT_CONFIG } from './config.js';
import {
  renderCheckSummary,
  renderComment,
  renderPerImageCheck,
  type ReportContext,
} from './report.js';
import { toPrInfo } from './pr.js';
import { locateImage, loadRun, readActualImage } from './run.js';
import {
  API,
  fetchZip,
  HEAD_SHA,
  mockArtifact,
  mockRepoTree,
  must,
  pull,
  testEnv,
  zipOf,
} from './test-utils.js';

// Fixtures in `__fixtures__/real/<runner>/` are what the canary builds of
// `@pixsame/playwright-visual-regression-diff` and
// `@pixsame/cypress-plugin-visual-regression-diff` (writing
// `visual-regression-manifest` 1.0.0-beta.5, format 1.0.0-beta.3) produced for
// one passing and one deliberately failing screenshot, run in a GitHub Actions
// environment. Machine specifics (repository, commit, host version) are
// scrubbed; the directory layout is the layout of the artifact zip.

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});
const loc = {
  installationId: 1,
  owner: 'o',
  repo: 'r',
  runId: 555,
  attempt: 1,
  headSha: HEAD_SHA,
};
const root = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '__fixtures__',
  'real',
);

const filesBelow = (dir: string, prefix = ''): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory()
      ? filesBelow(path.join(dir, d.name), `${prefix}${d.name}/`)
      : [`${prefix}${d.name}`],
  );

const zipOfFixture = (runner: string) => {
  const dir = path.join(root, runner);
  return zipOf(
    Object.fromEntries(
      filesBelow(dir).map((f) => [f, readFileSync(path.join(dir, f))]),
    ),
  );
};

const load = async (runner: string) => {
  mockArtifact(nock(API));
  const loaded = await loadRun(octokit, loc, DEFAULT_CONFIG, await testEnv(), {
    fetchImpl: fetchZip(zipOfFixture(runner)),
  });
  if (loaded.kind !== 'loaded') throw new Error('expected a loaded run');
  return loaded;
};

const ctxFor = (
  run: Awaited<ReturnType<typeof load>>['run'],
): ReportContext => ({
  run,
  runUrl: 'https://github.com/o/r/actions/runs/555',
  runId: 555,
  attempt: 1,
  headSha: HEAD_SHA,
  pr: toPrInfo(pull()),
  config: DEFAULT_CONFIG,
  images: () => null,
});

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const CASES = [
  {
    runner: 'playwright',
    failed: 'pages bad page_#0',
    baseline: 'tests/__image_snapshots__/pages bad page_#0.png',
    zipActual: 'tests/__image_snapshots__/pages bad page_#0.actual.png',
    testFile: 'tests/home.spec.ts',
    label: 'darwin / chromium',
    runnerLine: 'playwright 1.66.1 chromium v161.0.8219.4',
  },
  {
    runner: 'cypress',
    failed: 'bad page_#0',
    baseline: 'cypress/e2e/__image_snapshots__/bad page_#0.png',
    zipActual: 'cypress/e2e/__image_snapshots__/bad page_#0.actual.png',
    testFile: 'cypress/e2e/home.cy.js',
    label: 'darwin / electron',
    runnerLine: 'cypress 16.5.1 electron v150.0.7871.250',
  },
];

describe.each(CASES)('real $runner manifest', (c) => {
  it('loads without warnings, with the right entries, paths and labels', async () => {
    const { run } = await load(c.runner);
    expect(run.warnings).toEqual([]);
    expect(run.entries).toHaveLength(2);
    expect(run.counts).toMatchObject({ passed: 1, failed: 1 });
    const failed = must(run.needsHuman[0]);
    expect(run.needsHuman).toHaveLength(1);
    expect(failed.entry.name).toBe(c.failed);
    expect(failed.repoPaths.baseline).toBe(c.baseline);
    expect(failed.unapprovableReason).toBeUndefined();
    expect(failed.collidesWith).toEqual([]);
    expect(failed.keyHash).toMatch(/^[0-9a-f]{12}$/);
  });

  it('finds the images and the actual image matches the hash of the manifest', async () => {
    const loaded = await load(c.runner);
    const failed = must(loaded.run.needsHuman[0]);
    expect(locateImage(loaded, failed, 'actual')?.zipPath).toBe(c.zipActual);
    expect(locateImage(loaded, failed, 'baseline')?.zipPath).toBe(c.baseline);
    const bytes = must(await readActualImage(loaded, failed));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      failed.entry.hashes?.actual,
    );
  });

  it('passes the path, binding and repository checks of an approval', async () => {
    const { run } = await load(c.runner);
    const failed = must(run.needsHuman[0]);
    expect(checkEntryPaths(failed)).toBeNull();
    expect(
      checkEntryBinding(failed, {
        repository: 'o/r',
        expectedHeadSha: HEAD_SHA,
        runId: 555,
      }),
    ).toBeNull();
    // the writer ran on a pull request, so nothing is left unbound
    expect(renderComment(ctxFor(run))).not.toContain('not bound to this run');
  });

  it('renders the report from it', async () => {
    const { run } = await load(c.runner);
    const ctx = ctxFor(run);
    const summary = renderCheckSummary(ctx);
    expect(summary.title).toBe('1 screenshot needs a look, 1 passed');
    expect(summary.summary).toContain(c.runnerLine);
    expect(summary.summary).toContain(`\`${c.testFile}\``);
    expect(summary.summary).toContain(c.label);
    expect(summary.summary).toContain(`\`${c.baseline}\``);
    expect(summary.summary).toContain('| `' + c.failed + '` |');
    const comment = renderComment(ctx);
    expect(comment).toContain(`#### \`${c.failed}\``);
    expect(comment).toContain('threshold 1.00%');
    const perImage = renderPerImageCheck(must(run.needsHuman[0]), ctx);
    expect(perImage.summary).toContain('What changed');
  });

  it('approves it end to end: the actual bytes land on the baseline path', async () => {
    const loaded = await load(c.runner);
    const actual = must(
      await readActualImage(loaded, must(loaded.run.needsHuman[0])),
    );
    mockRepoTree({
      [c.baseline]: { mode: '100644', sha: 'old-blob' },
    });
    let tree: { path: string; mode: string }[] = [];
    let blob = '';
    nock(API)
      .get('/repos/o/r/git/ref/heads%2Ffeat%2Fx')
      .reply(200, { object: { sha: HEAD_SHA } })
      .post('/repos/o/r/git/blobs', (body) => {
        blob = body.content;
        return true;
      })
      .reply(201, { sha: 'new-blob' })
      .post('/repos/o/r/git/trees', (body) => {
        tree = body.tree;
        return true;
      })
      .reply(201, { sha: 'tree-1' })
      .post('/repos/o/r/git/commits')
      .reply(201, { sha: 'commit-1' })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
      .reply(200, {});
    const result = await approve(
      octokit,
      {
        owner: 'o',
        repo: 'r',
        branch: 'feat/x',
        expectedHeadSha: HEAD_SHA,
        runId: 555,
        selection: { names: [c.failed] },
        actor: { login: 'alice', id: 1 },
        commitMessage: 'approve {count} ({names})',
        runUrl: 'https://run',
      },
      {
        run: loaded.run,
        readActual: (e) => readActualImage(loaded, e),
      },
    );
    expect(result.commitSha).toBe('commit-1');
    expect(result.skipped).toEqual([]);
    expect(tree).toEqual([
      { path: c.baseline, mode: '100644', type: 'blob', sha: 'new-blob' },
    ]);
    expect(Buffer.from(blob, 'base64')).toEqual(actual);
  });
});
