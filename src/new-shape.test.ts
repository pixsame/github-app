import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { selectByName, unfamiliarKeyHashes } from './approve.js';
import { DEFAULT_CONFIG } from './config.js';
import { mergeManifests } from './manifest.js';
import { toPrInfo } from './pr.js';
import {
  displayName,
  renderCheckSummary,
  renderComment,
  renderPerImageCheck,
  type ReportContext,
} from './report.js';
import {
  entry,
  HEAD_SHA,
  manifest,
  mockRepoTree,
  must,
  pull,
} from './test-utils.js';

// Behaviour of the app's own features (display names, selection by name, text
// escaping, the unfamiliar-location guard, binding notes) on manifests of the
// open format: entries without a `target`, with `variant` and `renderer`, and
// paths relative to the manifest file.

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});
beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const withoutTarget = (overrides: Parameters<typeof entry>[0] = {}) =>
  entry({ target: undefined, ...overrides });

const runOf = (
  entries: ReturnType<typeof entry>[],
  overrides: Parameters<typeof manifest>[1] = {},
) =>
  mergeManifests([
    {
      artifactId: 9,
      artifactName: 'test',
      zipPath: 'm.json',
      manifest: manifest(entries, { target: undefined, ...overrides }),
    },
  ]);

const ctxFor = (run: ReturnType<typeof runOf>): ReportContext => ({
  run,
  runUrl: 'https://github.com/o/r/actions/runs/555',
  runId: 555,
  attempt: 1,
  headSha: HEAD_SHA,
  pr: toPrInfo(pull()),
  config: DEFAULT_CONFIG,
  images: () => null,
});

describe('selection by display name on manifests without a target', () => {
  it('selects an entry of a unique name even though nothing says where it ran', () => {
    const run = runOf([withoutTarget({ name: 'solo' }), withoutTarget()]);
    expect(run.entries.every((e) => e.target === undefined)).toBe(true);
    const picked = selectByName(run, ['solo']);
    expect(picked.entries.map((e) => e.entry.name)).toEqual(['solo']);
    expect(picked.ambiguous).toEqual([]);
    expect(picked.unknown).toEqual([]);
  });

  it('tells entries of one name apart by variant', () => {
    const run = runOf([
      withoutTarget({ variant: 'mobile' }),
      withoutTarget({ variant: 'desktop' }),
    ]);
    expect(run.entries.map((e) => displayName(e, run)).sort()).toEqual([
      'home_#0 (desktop)',
      'home_#0 (mobile)',
    ]);
    expect(selectByName(run, ['home_#0 (mobile)']).entries).toHaveLength(1);
    expect(selectByName(run, ['home_#0']).ambiguous).toEqual(['home_#0']);
  });

  it('tells entries of one name and no target apart by test file, and never guesses', () => {
    const other = withoutTarget({
      test: { filePath: '../e2e/about.cy.ts', titlePath: ['about'] },
    });
    const run = runOf([withoutTarget(), other]);
    const names = run.entries.map((e) => displayName(e, run)).sort();
    expect(names).toEqual([
      'home_#0 (cypress/e2e/about.cy.ts)',
      'home_#0 (cypress/e2e/home.cy.ts)',
    ]);
    const picked = selectByName(run, ['home_#0 (cypress/e2e/about.cy.ts)']);
    expect(picked.entries.map((e) => e.entry.test?.filePath)).toEqual([
      '../e2e/about.cy.ts',
    ]);
    // the bare name matches both: ambiguous, nothing selected
    const bare = selectByName(run, ['home_#0']);
    expect(bare.entries).toEqual([]);
    expect(bare.ambiguous).toEqual(['home_#0']);
  });

  it('shows target and test file when both are needed', () => {
    const a = entry({ target: { os: { name: 'linux' } } });
    const b = entry({
      target: { os: { name: 'linux' } },
      test: { filePath: '../e2e/about.cy.ts', titlePath: ['about'] },
    });
    const c = entry({ target: { os: { name: 'darwin' } } });
    const run = runOf([a, b, c]);
    expect(run.entries.map((e) => displayName(e, run)).sort()).toEqual([
      'home_#0 (darwin)',
      'home_#0 (linux, cypress/e2e/about.cy.ts)',
      'home_#0 (linux, cypress/e2e/home.cy.ts)',
    ]);
  });

  it('an entry without a test keeps the bare name', () => {
    const run = runOf([
      withoutTarget({ test: undefined }),
      withoutTarget({ name: 'b', test: undefined }),
    ]);
    expect(run.entries.map((e) => displayName(e, run)).sort()).toEqual([
      'b',
      'home_#0',
    ]);
  });
});

describe('manifest-controlled labels of the open format', () => {
  const hostile = entry({
    name: 'plain',
    variant: '<img src=x onerror=1>@victim [x](http://evil)',
    renderer: { backend: 'docker', name: 'chro`me\n## fake <b>' },
    target: {
      os: { name: '@team|<!--' },
      browser: { name: 'fire*fox_', version: '1' },
    },
    test: {
      filePath: '../e2e/a`b|<!-- c.cy.ts',
      titlePath: ['<!--', '@team'],
    },
  });
  // a second entry of the same name makes the label part of the display name
  const second = entry({ name: 'plain', variant: 'other' });
  const run = runOf([hostile, second], {
    runner: { name: 'run<script>', version: '1' },
    target: { browser: { name: '@evil', version: '<i>' } },
  });
  const ctx = ctxFor(run);

  it('keeps every derived label inert in every rendering', () => {
    const outputs = [
      renderComment(ctx),
      renderCheckSummary(ctx).summary,
      ...run.entries.map((e) => renderPerImageCheck(e, ctx).summary),
    ];
    for (const full of outputs) {
      // inline code spans render verbatim, so markup inside them is inert
      const out = full.replace(/`[^`\n]*`/g, '``');
      expect(out).not.toContain('<img');
      expect(out).not.toContain('<script>');
      expect(out).not.toContain('<b>');
      expect(out).not.toContain('<i>');
      expect(out).not.toContain('\n## fake');
      expect(out).not.toContain('[x](http://evil)');
      expect(out).not.toMatch(/@(victim|team|evil)/);
      expect(out.match(/<!--/g)?.length ?? 0).toBeLessThanOrEqual(1);
    }
  });
});

describe('unfamiliar locations with paths relative to the manifest', () => {
  const repoRef = { owner: 'o', repo: 'r' };
  const fresh = entry({
    name: 'fresh',
    status: 'missing-baseline',
    images: {
      baseline: { path: '../brand-new/fresh.png' },
      actual: { path: '../brand-new/fresh.actual.png' },
      diff: { path: null },
    },
  });

  it('judges the repository path derived from the manifest, not the manifest path', async () => {
    // `../e2e/...` in `cypress/screenshots` is `cypress/e2e/...`, next to a screenshot
    mockRepoTree({
      'cypress/e2e/__image_snapshots__/other_#0.png': '100644',
    });
    const run = runOf([entry(), fresh], { projectDir: 'cypress/screenshots' });
    const flagged = await unfamiliarKeyHashes(
      octokit,
      repoRef,
      HEAD_SHA,
      run.entries,
      undefined,
    );
    expect(
      run.entries
        .filter((e) => flagged.has(e.keyHash))
        .map((e) => e.repoPaths.baseline),
    ).toEqual(['cypress/brand-new/fresh.png']);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it('applies the configured project root to a manifest that does not say where it sits', async () => {
    mockRepoTree({ 'apps/web/e2e/seed.png': '100644' });
    const run = runOf(
      [
        entry({
          images: {
            baseline: { path: '../e2e/new.png' },
            actual: { path: '../e2e/new.actual.png' },
            diff: { path: null },
          },
        }),
      ],
      { projectDir: undefined },
    );
    const hinted = mergeManifests(
      run.sources.map((s) => ({ ...s })),
      { projectRootHint: 'apps/web/shots' },
    );
    expect(must(hinted.entries[0]).repoPaths.baseline).toBe(
      'apps/web/e2e/new.png',
    );
    const flagged = await unfamiliarKeyHashes(
      octokit,
      repoRef,
      HEAD_SHA,
      hinted.entries,
      undefined,
    );
    expect(flagged.size).toBe(0);
  });
});

describe('binding notes for partial ci blocks', () => {
  it('names the missing ci fields once per distinct set', () => {
    const run = runOf([entry()], { ci: { provider: 'github' } });
    const out = renderCheckSummary(ctxFor(run)).summary;
    expect(out).toContain(
      'the manifest does not say `ci.repositoryName`, `ci.buildId`, `ci.pullRequest.headSha`',
    );
    expect(out).toContain('not bound to this run by the manifest');
  });

  it('is quiet when the manifest says repository, run and commit', () => {
    const out = renderCheckSummary(ctxFor(runOf([entry()]))).summary;
    expect(out).not.toContain('not bound to this run');
  });

  it('reads the repository from ci.repositoryUrl', () => {
    const run = runOf([entry()], {
      ci: {
        provider: 'github',
        repositoryUrl: 'https://github.com/o/r',
        buildId: '555',
        pullRequest: { number: 7, headSha: HEAD_SHA },
      },
    });
    expect(renderCheckSummary(ctxFor(run)).summary).not.toContain(
      'not bound to this run',
    );
  });
});
