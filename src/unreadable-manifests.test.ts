import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './index.js';
import { DEFAULT_CONFIG } from './config.js';
import { legacyHint, loadRun } from './run.js';
import { renderCheckSummary, renderComment, headline } from './report.js';
import { toPrInfo } from './pr.js';
import {
  API,
  createTestProbot,
  entry,
  fetchZip,
  HEAD_SHA,
  manifest,
  MANIFEST_ZIP_PATH,
  mockArtifact,
  mockAuth,
  mockNoConfig,
  pull,
  testEnv,
  workflowRunPayload,
  zipOf,
} from './test-utils.js';
import { mergeManifests } from './manifest.js';

// What the app says about manifests it cannot (or need not) read: the old
// format, another format version, broken JSON, no entries.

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

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const LEGACY = JSON.stringify({
  version: 1,
  createdAt: '2026-09-22T10:00:00.000Z',
  platform: { os: 'linux', arch: 'x64' },
  ci: { provider: 'github', repository: 'o/r', runId: '555' },
  entries: [{ name: 'home_#0', status: 'failed', test: { file: 'a.cy.ts' } }],
});

const warningsFor = async (text: string) => {
  mockArtifact(nock(API));
  const loaded = await loadRun(octokit, loc, DEFAULT_CONFIG, await testEnv(), {
    fetchImpl: fetchZip(zipOf({ [MANIFEST_ZIP_PATH]: text })),
  });
  expect(loaded.kind).toBe('no-manifest');
  return loaded.warnings;
};

describe('manifests the app cannot read', () => {
  it('names the old format and what to do about it', async () => {
    const [warning] = await warningsFor(LEGACY);
    expect(warning).toContain('could not be read');
    expect(warning).toContain('format of version 1');
    expect(warning).toContain('@pixsame/cypress-plugin-visual-regression-diff');
    expect(warning).not.toContain('is required');
  });

  it('says which format version it reads when the manifest is of another one', async () => {
    const good = manifest();
    for (const [specVersion, expected] of [
      ['2.0.0', /major version 1 only/],
      ['1.0.0-beta.4', /read only by the release that wrote them/],
    ] as const) {
      const [warning] = await warningsFor(
        JSON.stringify({ ...good, specVersion }),
      );
      expect(warning).toMatch(expected);
      expect(warning).toContain(specVersion);
    }
  });

  it('reads a later stable version of the same major', async () => {
    mockArtifact(nock(API));
    const loaded = await loadRun(
      octokit,
      loc,
      DEFAULT_CONFIG,
      await testEnv(),
      {
        fetchImpl: fetchZip(
          zipOf({
            [MANIFEST_ZIP_PATH]: JSON.stringify({
              ...manifest(),
              specVersion: '1.2.0',
            }),
          }),
        ),
      },
    );
    expect(loaded.kind).toBe('loaded');
  });

  it.each(['not json {', '', 'null', '[]'])(
    'gives a clear warning for the invalid content %j',
    async (text) => {
      const [warning] = await warningsFor(text);
      expect(warning).toMatch(/could not be read: Invalid manifest/);
      expect(warning).toMatch(/not valid JSON|expected object/);
    },
  );

  it('keeps reading the other manifests of a run when one is unreadable', async () => {
    mockArtifact(nock(API));
    const loaded = await loadRun(
      octokit,
      loc,
      DEFAULT_CONFIG,
      await testEnv(),
      {
        fetchImpl: fetchZip(
          zipOf({
            [MANIFEST_ZIP_PATH]: JSON.stringify(manifest()),
            'cypress/screenshots/visual-regression-manifest.old.json': LEGACY,
          }),
        ),
      },
    );
    if (loaded.kind !== 'loaded') throw new Error('expected a loaded run');
    expect(loaded.run.needsHuman).toHaveLength(1);
    expect(loaded.run.warnings).toEqual([
      expect.stringContaining('format of version 1'),
    ]);
  });

  it('only calls a manifest legacy when it has a numeric version and no reportFormat', () => {
    expect(legacyHint(LEGACY)).toBeDefined();
    expect(legacyHint('{"version":"1"}')).toBeUndefined();
    expect(legacyHint('{"version":1,"reportFormat":"x"}')).toBeUndefined();
    expect(legacyHint('nope')).toBeUndefined();
  });

  it('puts the warning, escaped, into the neutral check of the run', async () => {
    let check: { output: { summary: string; title: string } } | undefined;
    const scope = nock(API);
    mockAuth(scope);
    scope.get('/repos/o/r/pulls/7').reply(200, pull());
    mockNoConfig(scope);
    mockArtifact(scope);
    scope
      .get(`/repos/o/r/commits/${HEAD_SHA}/check-runs`)
      .query(true)
      .reply(200, { total_count: 0, check_runs: [] })
      .post('/repos/o/r/check-runs', (body) => {
        check = body;
        return true;
      })
      .reply(201, { id: 1 });
    const hostile = JSON.stringify({
      ...manifest(),
      specVersion: '9.0.0 <!-- @victim [x](http://evil)',
    });
    const env = await testEnv();
    const probot = await createTestProbot(
      createApp({
        env,
        fetchImpl: fetchZip(zipOf({ [MANIFEST_ZIP_PATH]: hostile })),
      }),
    );
    await probot.receive({
      id: '1',
      name: 'workflow_run',
      payload: workflowRunPayload(),
    } as never);
    expect(check?.output.title).toBe('No visual regression manifest found');
    expect(check?.output.summary).toContain('could not be read');
    expect(check?.output.summary).not.toContain('<!--');
    expect(check?.output.summary).not.toMatch(/@victim/);
    expect(check?.output.summary).not.toContain('[x](http://evil)');
  });
});

describe('a manifest without entries', () => {
  const run = mergeManifests([
    {
      artifactId: 9,
      artifactName: 'test',
      zipPath: 'm.json',
      manifest: manifest([]),
    },
  ]);
  const ctx = {
    run,
    runUrl: 'https://github.com/o/r/actions/runs/555',
    runId: 555,
    attempt: 1,
    headSha: HEAD_SHA,
    pr: toPrInfo(pull()),
    config: DEFAULT_CONFIG,
    images: () => null,
  };

  it('says so instead of claiming that every comparison passed', () => {
    expect(headline(ctx)).toBe('no screenshots in this run');
    const summary = renderCheckSummary(ctx).summary;
    expect(summary).toContain('lists no screenshots');
    expect(summary).not.toContain('Every comparison passed');
    expect(renderComment(ctx)).toContain('no screenshots in this run');
  });

  it('is not mistaken for an empty run when it has entries', () => {
    const full = mergeManifests([
      {
        artifactId: 9,
        artifactName: 'test',
        zipPath: 'm.json',
        manifest: manifest([entry({ status: 'passed' })]),
      },
    ]);
    expect(headline({ ...ctx, run: full })).toBe('1 passed');
  });
});
