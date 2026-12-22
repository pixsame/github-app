import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isManifestFileName } from 'visual-regression-manifest';
import { describe, expect, it } from 'vitest';
import {
  entryTargetLabel,
  ManifestParseError,
  mergeManifests,
  parseManifest,
  parseManifestJson,
  selectEntries,
  sourceLabel,
  type ManifestSource,
} from './manifest.js';
import {
  entry,
  HEAD_SHA,
  manifest,
  MANIFEST_ZIP_PATH,
  must,
  OTHER_SHA,
} from './test-utils.js';

const source = (
  m = manifest(),
  overrides: Partial<ManifestSource> = {},
): ManifestSource => ({
  artifactId: 9,
  artifactName: 'test',
  zipPath: MANIFEST_ZIP_PATH,
  manifest: m,
  ...overrides,
});

const fixture = (...segments: string[]) =>
  readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '__fixtures__',
      ...segments,
    ),
    'utf8',
  );

describe('parseManifest', () => {
  it('accepts a standard manifest and keeps unknown fields', () => {
    const parsed = parseManifest(
      { ...manifest(), extra: { future: { x: 1 } } },
      'test:m.json',
    );
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.extra).toEqual({ future: { x: 1 } });
  });

  it('rejects other format versions and broken entries', () => {
    expect(() =>
      parseManifest({ ...manifest(), specVersion: '2.0.0' }, 'x'),
    ).toThrow(ManifestParseError);
    expect(() =>
      parseManifest(manifest([{ ...entry(), status: 'weird' } as never]), 'x'),
    ).toThrow(/status/);
    expect(() => parseManifest('nope', 'x')).toThrow(/Invalid manifest x/);
    expect(() => parseManifestJson('not json', 'x')).toThrow(
      /Invalid manifest x: .*not valid JSON/,
    );
  });

  it('does not read the old `version: 1` shape (never released outside the old package)', () => {
    const legacy = {
      version: 1,
      createdAt: '2026-09-22T10:00:00.000Z',
      updatedAt: '2026-09-22T10:03:12.481Z',
      projectRoot: '/home/runner/work/r/r/examples/next',
      platform: { os: 'linux', arch: 'x64' },
      ci: null,
      options: {},
      runner: { name: 'cypress' },
      entries: [],
    };
    expect(() => parseManifest(legacy, 'legacy')).toThrow(ManifestParseError);
  });
});

describe('a manifest written by the Cypress plugin', () => {
  it('is named so that the default glob finds it', () => {
    expect(isManifestFileName(MANIFEST_ZIP_PATH)).toBe(true);
    expect(MANIFEST_ZIP_PATH).toBe(
      'cypress/screenshots/visual-regression-manifest.e2e.json',
    );
  });

  it('parses and merges through the app', () => {
    const where = sourceLabel({
      artifactName: 'test',
      zipPath: MANIFEST_ZIP_PATH,
    });
    const parsed = parseManifestJson(
      fixture('cypress', 'visual-regression-manifest.e2e.json'),
      where,
    );
    expect(parsed.runner).toMatchObject({ name: 'cypress', version: '16.1.0' });
    expect(parsed.runner?.extra?.cypress).toMatchObject({ testingType: 'e2e' });

    const run = mergeManifests([source(parsed)], {
      headSha: HEAD_SHA,
      buildId: 555,
      repositoryName: 'o/r',
      projectRootHint: 'somewhere/else', // the manifest's projectDir wins over the hint
    });
    expect(run.warnings).toEqual([]);
    expect(run.counts).toMatchObject({ passed: 1, failed: 1 });
    expect(run.entries.map((e) => e.entry.name)).toEqual([
      'about_#0',
      'home_#0',
    ]);
    expect(run.needsHuman.map((e) => e.entry.name)).toEqual(['home_#0']);
    const failed = must(run.needsHuman[0]);
    expect(failed.unapprovableReason).toBeUndefined();
    // paths are relative to the manifest in the file, repository-relative for approving
    expect(failed.entry.images.baseline.path).toBe(
      '../e2e/__image_snapshots__/home_#0.png',
    );
    expect(failed.repoPaths).toEqual({
      baseline: 'examples/next/cypress/e2e/__image_snapshots__/home_#0.png',
      actual:
        'examples/next/cypress/e2e/__image_snapshots__/home_#0.actual.png',
      diff: 'examples/next/cypress/e2e/__image_snapshots__/home_#0.diff.png',
    });
    expect(failed.source).toMatchObject({
      artifactId: 9,
      artifactName: 'test',
      zipPath: MANIFEST_ZIP_PATH,
    });
    // the label comes from the run's target
    expect(entryTargetLabel(failed)).toBe('linux / chrome');
    expect(
      selectEntries(run, { names: ['home_#0 (linux / chrome)'] }).entries,
    ).toEqual([failed]);
  });

  it('falls back to the configured directory for a manifest without projectDir', () => {
    const parsed = parseManifestJson(
      fixture('cypress', 'visual-regression-manifest.e2e.json'),
      'c',
    );
    const rest = { ...parsed, projectDir: undefined };
    const run = mergeManifests([source(rest)], {
      projectRootHint: 'apps/web/cypress/screenshots',
    });
    expect(must(run.needsHuman[0]).repoPaths.baseline).toBe(
      'apps/web/cypress/e2e/__image_snapshots__/home_#0.png',
    );
    // without a hint the paths climb out of an unknown root: not approvable
    expect(
      must(mergeManifests([source(rest)]).needsHuman[0]).unapprovableReason,
    ).toMatch(/outside the repository/);
  });
});

describe('manifests written by the Playwright package (one per worker)', () => {
  const workers = ['w0', 'w1'].map((worker) => {
    const file = `visual-regression-manifest.playwright.${worker}.json`;
    const zipPath = `test-results/${file}`;
    return source(parseManifestJson(fixture('playwright', file), zipPath), {
      zipPath,
      artifactName: 'playwright',
    });
  });

  it('are named so that the default glob finds them', () => {
    for (const { zipPath } of workers) {
      expect(isManifestFileName(zipPath)).toBe(true);
    }
  });

  it('merge into one run, told apart by their target', () => {
    const run = mergeManifests(workers, {
      headSha: HEAD_SHA,
      buildId: 555,
      repositoryName: 'o/r',
    });
    expect(run.warnings).toEqual([]);
    expect(run.sources).toHaveLength(2);
    // the same screenshot names from two workers stay apart: another browser, another baseline
    expect(
      run.entries.map((e) => [
        e.entry.name,
        e.entry.status,
        entryTargetLabel(e),
      ]),
    ).toEqual([
      ['footer', 'passed', 'linux / chromium'],
      ['footer', 'passed', 'linux / firefox'],
      ['header', 'failed', 'linux / chromium'],
      ['header', 'failed', 'linux / firefox'],
    ]);
    expect(run.counts).toMatchObject({ passed: 2, failed: 2 });
    expect(run.needsHuman.map((e) => e.repoPaths.baseline)).toEqual([
      'tests/home.spec.ts-snapshots/header-chromium-linux.png',
      'tests/home.spec.ts-snapshots/header-firefox-linux.png',
    ]);
    const firefox = must(run.needsHuman[1]);
    expect(firefox.unapprovableReason).toBeUndefined();
    expect(firefox.collidesWith).toEqual([]);
    expect(firefox.repoPaths.actual).toBe(
      'test-results/home-header-renders-firefox/header-firefox-linux-actual.png',
    );
    expect(firefox.source.artifactName).toBe('playwright');
    expect(
      selectEntries(run, { names: ['header (linux / firefox)'] }).entries,
    ).toEqual([firefox]);
    // a bare name selects every target of it
    expect(selectEntries(run, { names: ['header'] }).entries).toHaveLength(2);
  });

  it('warns about a worker of another run', () => {
    const { warnings } = mergeManifests(workers, { buildId: 999 });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(
      /^playwright:test-results\/visual-regression-manifest\.playwright\.w0\.json: manifest belongs to run 555, not 999/,
    );
  });
});

describe('mergeManifests', () => {
  it('merges entries across sources, later attempts winning', () => {
    const first = manifest([entry({ status: 'failed' })]);
    const retried = manifest([entry({ status: 'passed' })], {
      ci: { ...must(manifest().ci), runAttempt: '2' },
    });
    const other = manifest(
      [
        entry({
          name: 'about_#0',
          target: {
            os: { name: 'darwin' },
            browser: { name: 'chrome', version: '1' },
          },
        }),
      ],
      { ci: null },
    );
    const run = mergeManifests(
      [
        source(retried, { artifactId: 10 }),
        source(first),
        source(other, { artifactId: 11 }),
      ],
      { headSha: HEAD_SHA, buildId: 555, repositoryName: 'o/r' },
    );
    expect(
      run.entries.map((e) => [e.entry.name, e.entry.status, e.runAttempt]),
    ).toEqual([
      ['about_#0', 'failed', 1],
      ['home_#0', 'passed', 2],
    ]);
    expect(run.counts).toMatchObject({ passed: 1, failed: 1 });
    expect(run.needsHuman.map((e) => e.entry.name)).toEqual(['about_#0']);
    expect(run.warnings).toEqual([]);
    expect(run.entries[1]?.source.artifactId).toBe(10);
    expect(run.entries[1]?.repoPaths).toEqual({
      baseline: 'cypress/e2e/__image_snapshots__/home_#0.png',
      actual: 'cypress/e2e/__image_snapshots__/home_#0.actual.png',
      diff: 'cypress/e2e/__image_snapshots__/home_#0.diff.png',
    });
  });

  it('names the artifact and the zip path in warnings', () => {
    const m = manifest([], {
      ci: {
        ...must(manifest().ci),
        pullRequest: { number: 7, headSha: OTHER_SHA },
        buildId: '1',
        repositoryName: 'x/y',
      },
    });
    const { warnings } = mergeManifests([source(m)], {
      headSha: HEAD_SHA,
      buildId: 555,
      repositoryName: 'o/r',
    });
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(
      /^test:cypress\/screenshots\/visual-regression-manifest\.e2e\.json: manifest was written for commit bbbbbbb/,
    );
    // a label given by the caller is kept
    expect(
      mergeManifests([source(m, { label: 'custom' })], { headSha: HEAD_SHA })
        .warnings[0],
    ).toMatch(/^custom: /);
  });

  it('marks entries that cannot be approved from CI', () => {
    const outside = manifest([
      entry({
        images: {
          ...entry().images,
          baseline: { path: '../../../outside.png' },
        },
      }),
    ]);
    const noActual = manifest([
      entry({ images: { ...entry().images, actual: { path: null } } }),
    ]);
    expect(
      mergeManifests([source(outside)]).needsHuman[0]?.unapprovableReason,
    ).toMatch(/outside the repository/);
    expect(
      mergeManifests([source(noActual)]).needsHuman[0]?.unapprovableReason,
    ).toMatch(/kept no/);
  });
});

describe('selectEntries', () => {
  const run = mergeManifests([
    source(
      manifest([
        entry(),
        entry({ name: 'about_#0' }),
        entry({
          name: 'about_#0',
          target: {
            os: { name: 'darwin' },
            browser: { name: 'chrome', version: '1' },
          },
        }),
      ]),
    ),
  ]);

  it('selects everything that needs a human', () => {
    expect(selectEntries(run, 'all').entries).toHaveLength(3);
  });

  it('selects by key hash and by name', () => {
    const hash = must(run.entries[0]).keyHash;
    expect(
      selectEntries(run, { keyHashes: [hash, 'ffffffffffff'] }),
    ).toMatchObject({ entries: [run.entries[0]], unknown: ['ffffffffffff'] });
    const byName = selectEntries(run, { names: ['about_#0', 'nope'] });
    expect(byName.entries).toHaveLength(2);
    expect(byName.unknown).toEqual(['nope']);
    expect(
      selectEntries(run, { names: ['about_#0 (darwin / chrome)'] }).entries,
    ).toHaveLength(1);
  });
});
