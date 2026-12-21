import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checkEntryBinding, checkEntryPaths } from './approval-guard.js';
import { approve, selectByName } from './approve.js';
import { DEFAULT_CONFIG } from './config.js';
import {
  displayName,
  renderCheckSummary,
  renderComment,
  renderPerImageCheck,
  type ReportContext,
} from './report.js';
import {
  entryTargetLabel,
  mergeManifests,
  parseManifestJson,
} from './manifest.js';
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
// environment. `playwright` and `cypress` come from macOS (arm64), the `-linux`
// ones from Linux containers (arm64; the official Playwright image and
// `cypress/included`). Machine specifics (repository, commit, host version)
// are scrubbed; the directory layout is the layout of the artifact zip.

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

const zipOfFixture = (dir_: string) => {
  const dir = path.join(root, dir_);
  return zipOf(
    Object.fromEntries(
      filesBelow(dir).map((f) => [f, readFileSync(path.join(dir, f))]),
    ),
  );
};

const load = async (dir: string) => {
  mockArtifact(nock(API));
  const loaded = await loadRun(octokit, loc, DEFAULT_CONFIG, await testEnv(), {
    fetchImpl: fetchZip(zipOfFixture(dir)),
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
    dir: 'playwright',
    failed: 'pages bad page_#0',
    baseline: 'tests/__image_snapshots__/pages bad page_#0.png',
    zipActual: 'tests/__image_snapshots__/pages bad page_#0.actual.png',
    testFile: 'tests/home.spec.ts',
    label: 'darwin / chromium',
    runnerLine: 'playwright 1.66.1 chromium v161.0.8219.4',
  },
  {
    dir: 'cypress',
    failed: 'bad page_#0',
    baseline: 'cypress/e2e/__image_snapshots__/bad page_#0.png',
    zipActual: 'cypress/e2e/__image_snapshots__/bad page_#0.actual.png',
    testFile: 'cypress/e2e/home.cy.js',
    label: 'darwin / electron',
    runnerLine: 'cypress 16.5.1 electron v150.0.7871.250',
  },
  {
    dir: 'playwright-linux',
    failed: 'pages bad page_#0',
    baseline: 'tests/__image_snapshots__/pages bad page_#0.png',
    zipActual: 'tests/__image_snapshots__/pages bad page_#0.actual.png',
    testFile: 'tests/home.spec.ts',
    label: 'linux / chromium',
    runnerLine: 'playwright 1.66.1 chromium v161.0.8219.4',
  },
  {
    // Playwright on macOS with `remoteBrowser()`: the pixels come from the
    // official Linux image, the target still names the host OS
    dir: 'playwright-docker',
    failed: 'pages bad page_#0',
    baseline: 'tests/__image_snapshots__/pages bad page_#0.png',
    zipActual: 'tests/__image_snapshots__/pages bad page_#0.actual.png',
    testFile: 'tests/home.spec.ts',
    label: 'darwin / chromium (docker chromium)',
    runnerLine: 'playwright 1.66.1 chromium v161.0.8219.4',
  },
  {
    dir: 'cypress-linux',
    failed: 'bad page_#0',
    baseline: 'cypress/e2e/__image_snapshots__/bad page_#0.png',
    zipActual: 'cypress/e2e/__image_snapshots__/bad page_#0.actual.png',
    testFile: 'cypress/e2e/home.cy.js',
    label: 'linux / electron',
    runnerLine: 'cypress 16.5.1 electron v150.0.7871.250',
  },
];

describe.each(CASES)('real $dir manifest', (c) => {
  it('loads without warnings, with the right entries, paths and labels', async () => {
    const { run } = await load(c.dir);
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
    const loaded = await load(c.dir);
    const failed = must(loaded.run.needsHuman[0]);
    expect(locateImage(loaded, failed, 'actual')?.zipPath).toBe(c.zipActual);
    expect(locateImage(loaded, failed, 'baseline')?.zipPath).toBe(c.baseline);
    const bytes = must(await readActualImage(loaded, failed));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      failed.entry.hashes?.actual,
    );
  });

  it('passes the path, binding and repository checks of an approval', async () => {
    const { run } = await load(c.dir);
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
    const { run } = await load(c.dir);
    const ctx = ctxFor(run);
    const summary = renderCheckSummary(ctx);
    expect(summary.title).toBe('1 screenshot needs a look, 1 passed');
    expect(summary.summary).toContain(c.runnerLine);
    expect(summary.summary).toContain(`\`${c.testFile}\``);
    // the label sits in a table cell, where parentheses are escaped
    expect(summary.summary).toContain(c.label.replace(/[()]/g, '\\$&'));
    expect(summary.summary).toContain(`\`${c.baseline}\``);
    expect(summary.summary).toContain('| `' + c.failed + '` |');
    const comment = renderComment(ctx);
    expect(comment).toContain(`#### \`${c.failed}\``);
    expect(comment).toContain('threshold 1.00%');
    const perImage = renderPerImageCheck(must(run.needsHuman[0]), ctx);
    expect(perImage.summary).toContain('What changed');
  });

  it('approves it end to end: the actual bytes land on the baseline path', async () => {
    const loaded = await load(c.dir);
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

describe('the same screenshots from macOS and from Linux in one run', () => {
  const DIRS = ['playwright', 'playwright-linux', 'cypress', 'cypress-linux'];
  const mixedRun = (dirs: string[] = DIRS) =>
    mergeManifests(
      dirs.flatMap((dir, artifactId) =>
        filesBelow(path.join(root, dir))
          .filter((f) => f.endsWith('.json'))
          .map((zipPath) => ({
            artifactId,
            artifactName: dir,
            zipPath,
            manifest: parseManifestJson(
              readFileSync(path.join(root, dir, zipPath), 'utf8'),
              `${dir}:${zipPath}`,
            ),
          })),
      ),
      {
        headSha: HEAD_SHA,
        buildId: 555,
        repositoryName: 'o/r',
      },
    );

  it('keeps every entry apart: own key hash, own label, own selectable name', () => {
    const run = mixedRun();
    expect(run.warnings).toEqual([]);
    expect(run.entries).toHaveLength(8);
    expect(new Set(run.entries.map((e) => e.keyHash)).size).toBe(8);
    const names = run.entries.map((e) => displayName(e, run)).sort();
    expect(names).toEqual([
      'bad page_#0 (darwin / electron)',
      'bad page_#0 (linux / electron)',
      'ok page_#0 (darwin / electron)',
      'ok page_#0 (linux / electron)',
      'pages bad page_#0 (darwin / chromium)',
      'pages bad page_#0 (linux / chromium)',
      'pages ok page_#0 (darwin / chromium)',
      'pages ok page_#0 (linux / chromium)',
    ]);
    expect(new Set(names).size).toBe(8);
    expect(run.entries.map(entryTargetLabel).sort()).toEqual([
      'darwin / chromium',
      'darwin / chromium',
      'darwin / electron',
      'darwin / electron',
      'linux / chromium',
      'linux / chromium',
      'linux / electron',
      'linux / electron',
    ]);
    // the bare name is shared by two platforms, so it picks nothing
    expect(selectByName(run, ['pages bad page_#0'])).toEqual({
      entries: [],
      unknown: [],
      ambiguous: ['pages bad page_#0'],
    });
    const picked = selectByName(run, ['pages bad page_#0 (linux / chromium)']);
    expect(picked.entries).toHaveLength(1);
    expect(entryTargetLabel(must(picked.entries[0]))).toBe('linux / chromium');
  });

  it('flags the platforms that write one baseline file, leaves them out of "approve all" and approves the picked one on its own', async () => {
    const run = mixedRun();
    const failing = run.needsHuman;
    expect(failing).toHaveLength(4);
    expect(failing.every((e) => e.collidesWith.length === 1)).toBe(true);
    const ctx = {
      ...ctxFor(run),
      images: () => null,
    };
    const comment = renderComment(ctx);
    expect(comment).toContain('`pages bad page_#0 (linux / chromium)`');
    expect(comment).toContain('`pages bad page_#0 (darwin / chromium)`');
    expect(comment).toContain('shares its baseline file with another target');

    const actualOf = (e: (typeof run.entries)[number]): Buffer => {
      const dir = e.entry.target?.os?.name === 'linux' ? 'linux' : '';
      const base = e.entry.name.startsWith('pages ') ? 'playwright' : 'cypress';
      const rel = must(e.repoPaths.baseline).replace(/\.png$/, '.actual.png');
      return readFileSync(path.join(root, dir ? `${base}-${dir}` : base, rel));
    };
    const request = (selection: Parameters<typeof approve>[1]['selection']) =>
      ({
        owner: 'o',
        repo: 'r',
        branch: 'feat/x',
        expectedHeadSha: HEAD_SHA,
        runId: 555,
        selection,
        actor: { login: 'alice', id: 1 },
        commitMessage: 'approve {count} ({names})',
        runUrl: 'https://run',
      }) as const;
    const existing = Object.fromEntries(
      failing.map((e) => [
        must(e.repoPaths.baseline),
        { mode: '100644', sha: 'old-blob' },
      ]),
    );
    mockRepoTree(existing);
    nock(API)
      .get('/repos/o/r/git/ref/heads%2Ffeat%2Fx')
      .reply(200, { object: { sha: HEAD_SHA } });
    const all = await approve(octokit, request('all'), {
      run,
      readActual: async (e) => actualOf(e),
    });
    expect(all.commitSha).toBeNull();
    expect(all.approved).toEqual([]);
    expect(all.skipped.map((s) => s.reason)).toEqual(
      failing.map(
        () => 'several targets write this baseline; approve them one by one',
      ),
    );

    const target = must(
      selectByName(run, ['pages bad page_#0 (linux / chromium)']).entries[0],
    );
    let blob = '';
    nock(API)
      .get('/repos/o/r/git/ref/heads%2Ffeat%2Fx')
      .reply(200, { object: { sha: HEAD_SHA } })
      .post('/repos/o/r/git/blobs', (body) => {
        blob = body.content;
        return true;
      })
      .reply(201, { sha: 'new-blob' })
      .post('/repos/o/r/git/trees')
      .reply(201, { sha: 'tree-1' })
      .post('/repos/o/r/git/commits')
      .reply(201, { sha: 'commit-1' })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
      .reply(200, {});
    const one = await approve(
      octokit,
      request({ names: ['pages bad page_#0 (linux / chromium)'] }),
      { run, readActual: async (e) => actualOf(e) },
    );
    expect(one.commitSha).toBe('commit-1');
    expect(one.approved).toEqual([target]);
    expect(Buffer.from(blob, 'base64')).toEqual(actualOf(target));
  });

  it('tells a native macOS run from a Docker renderer on the same host by the renderer', () => {
    const run = mixedRun(['playwright', 'playwright-docker']);
    expect(run.warnings).toEqual([]);
    const names = run.entries.map((e) => displayName(e, run)).sort();
    expect(names).toEqual([
      'pages bad page_#0 (darwin / chromium (docker chromium))',
      'pages bad page_#0 (darwin / chromium)',
      'pages ok page_#0 (darwin / chromium (docker chromium))',
      'pages ok page_#0 (darwin / chromium)',
    ]);
    expect(
      selectByName(run, ['pages bad page_#0 (darwin / chromium)']).entries,
    ).toHaveLength(1);
    expect(
      selectByName(run, [
        'pages bad page_#0 (darwin / chromium (docker chromium))',
      ]).entries,
    ).toHaveLength(1);
  });
});
