import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from './config.js';
import { isBusyError, verifyImageToken } from './images.js';
import {
  ensureArtifact,
  imageUrlsFor,
  loadRun,
  locateImage,
  readActualImage,
  resolveImage,
} from './run.js';
import {
  API,
  artifactListing,
  entry,
  failingArtifactZip,
  fetchZip,
  HEAD_SHA,
  manifest,
  MANIFEST_ZIP_PATH,
  mockArtifact,
  png,
  testEnv,
  must,
  zipOf,
} from './test-utils.js';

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

describe('loadRun', () => {
  it('downloads once, then serves the cache', async () => {
    const env = await testEnv();
    const zip = failingArtifactZip();
    const scope = mockArtifact(nock(API));

    const first = await loadRun(octokit, loc, DEFAULT_CONFIG, env, {
      fetchImpl: fetchZip(zip),
    });
    expect(first.kind).toBe('loaded');
    if (first.kind !== 'loaded') return;
    expect(first.run.needsHuman.map((e) => e.entry.name)).toEqual(['home_#0']);
    expect(
      locateImage(first, must(first.run.entries[0]), 'diff')?.zipPath,
    ).toBe('cypress/e2e/__image_snapshots__/home_#0.diff.png');
    expect(await readActualImage(first, must(first.run.entries[0]))).toEqual(
      png('actual'),
    );
    expect(scope.isDone()).toBe(true);

    // only the listing is requested the second time
    nock(API)
      .get('/repos/o/r/actions/runs/555/artifacts')
      .query(true)
      .reply(200, artifactListing());
    const second = await loadRun(octokit, loc, DEFAULT_CONFIG, env, {
      fetchImpl: () => Promise.reject(new Error('must not download again')),
    });
    expect(second.kind).toBe('loaded');
  });

  it('keeps to the recorded artifacts when the listing spans run attempts', async () => {
    // measured against real GitHub: after `gh run rerun --failed` the run
    // (run_attempt 2) still lists its attempt-1 artifact next to the new one,
    // and an artifact only names its run, not the attempt
    const workflowRun = {
      id: 555,
      repository_id: 1,
      head_repository_id: 1,
      head_branch: 'feat/x',
      head_sha: HEAD_SHA,
    };
    const listing = {
      total_count: 2,
      artifacts: [
        { ...artifactListing().artifacts[0], id: 9, workflow_run: workflowRun },
        {
          ...artifactListing().artifacts[0],
          id: 10,
          name: 'test-retry',
          workflow_run: workflowRun,
        },
      ],
    };
    const env = await testEnv();
    const downloaded: string[] = [];
    nock(API)
      .get('/repos/o/r/actions/runs/555/artifacts')
      .query(true)
      .reply(200, listing)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .reply(302, '', { location: 'https://blob.example.test/9.zip' });
    const loaded = await loadRun(
      octokit,
      { ...loc, artifactIds: [9] },
      DEFAULT_CONFIG,
      env,
      {
        fetchImpl: (url) => {
          downloaded.push(String(url));
          return fetchZip(failingArtifactZip())(url);
        },
      },
    );
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind !== 'loaded') return;
    expect(loaded.artifacts.map((a) => a.artifact.id)).toEqual([9]);
    expect(downloaded).toEqual(['https://blob.example.test/9.zip']);
  });

  it('reports missing artifacts, missing manifests and unreadable manifests', async () => {
    const env = await testEnv();
    nock(API)
      .get('/repos/o/r/actions/runs/555/artifacts')
      .query(true)
      .reply(200, artifactListing({ expired: true }));
    expect(await loadRun(octokit, loc, DEFAULT_CONFIG, env)).toMatchObject({
      kind: 'no-artifacts',
      expiredArtifacts: [{ id: 9 }],
    });

    mockArtifact(nock(API));
    expect(
      await loadRun(octokit, loc, DEFAULT_CONFIG, env, {
        fetchImpl: fetchZip(zipOf({ 'a.png': png('a') })),
      }),
    ).toMatchObject({ kind: 'no-manifest' });

    const env2 = await testEnv();
    mockArtifact(nock(API));
    expect(
      await loadRun(octokit, loc, DEFAULT_CONFIG, env2, {
        fetchImpl: fetchZip(zipOf({ [MANIFEST_ZIP_PATH]: 'not json' })),
      }),
    ).toMatchObject({
      kind: 'no-manifest',
      warnings: [expect.stringContaining('could not be read')],
    });
  });

  it('merges the per-worker manifests of a Playwright run and finds their images', async () => {
    const env = await testEnv();
    const dir = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '__fixtures__',
      'playwright',
    );
    const results = (browser: string) =>
      `test-results/home-header-renders-${browser}/header-${browser}-linux`;
    const zip = zipOf({
      ...Object.fromEntries(
        ['w0', 'w1'].map((w) => [
          `test-results/visual-regression-manifest.playwright.${w}.json`,
          readFileSync(
            path.join(dir, `visual-regression-manifest.playwright.${w}.json`),
            'utf8',
          ),
        ]),
      ),
      ...Object.fromEntries(
        ['chromium', 'firefox'].flatMap((b) => [
          [
            `tests/home.spec.ts-snapshots/header-${b}-linux.png`,
            png(`base-${b}`),
          ],
          [`${results(b)}-actual.png`, png(`actual-${b}`)],
          [`${results(b)}-diff.png`, png(`diff-${b}`)],
        ]),
      ),
    });
    mockArtifact(nock(API));
    const loaded = await loadRun(octokit, loc, DEFAULT_CONFIG, env, {
      fetchImpl: fetchZip(zip),
    });
    if (loaded.kind !== 'loaded') throw new Error('expected a loaded run');
    expect(loaded.run.warnings).toEqual([]);
    expect(loaded.run.needsHuman.map((e) => e.repoPaths.baseline)).toEqual([
      'tests/home.spec.ts-snapshots/header-chromium-linux.png',
      'tests/home.spec.ts-snapshots/header-firefox-linux.png',
    ]);
    const firefox = must(loaded.run.needsHuman[1]);
    // `../tests/...` and `./home-header-...` in the manifest, resolved against its place in the zip
    expect(locateImage(loaded, firefox, 'baseline')?.zipPath).toBe(
      'tests/home.spec.ts-snapshots/header-firefox-linux.png',
    );
    expect(await readActualImage(loaded, firefox)).toEqual(
      png('actual-firefox'),
    );
  });

  it("finds images uploaded from another root than the manifest's", async () => {
    const env = await testEnv();
    // the manifest sits in `cypress/screenshots`, the images were uploaded with a `repo/` prefix
    const zip = zipOf({
      [MANIFEST_ZIP_PATH]: JSON.stringify(manifest([entry()])),
      'repo/cypress/e2e/__image_snapshots__/home_#0.actual.png': png('actual'),
    });
    mockArtifact(nock(API));
    const loaded = await loadRun(octokit, loc, DEFAULT_CONFIG, env, {
      fetchImpl: fetchZip(zip),
    });
    if (loaded.kind !== 'loaded') throw new Error('expected a loaded run');
    expect(
      locateImage(loaded, must(loaded.run.entries[0]), 'actual')?.zipPath,
    ).toBe('repo/cypress/e2e/__image_snapshots__/home_#0.actual.png');
  });

  it('skips artifacts over the download budget', async () => {
    const env = await testEnv({ MAX_ARTIFACT_BYTES: '10' });
    nock(API)
      .get('/repos/o/r/actions/runs/555/artifacts')
      .query(true)
      .reply(200, artifactListing());
    const result = await loadRun(octokit, loc, DEFAULT_CONFIG, env);
    expect(result).toMatchObject({
      kind: 'no-manifest',
      warnings: [expect.stringContaining('over the download budget')],
    });
  });
});

describe('imageUrlsFor', () => {
  it('signs one link per available image and honours images: false', async () => {
    const env = await testEnv({ IMAGE_URL_TTL_HOURS: '1' });
    mockArtifact(nock(API));
    const loaded = await loadRun(octokit, loc, DEFAULT_CONFIG, env, {
      fetchImpl: fetchZip(
        zipOf({
          [MANIFEST_ZIP_PATH]: JSON.stringify(manifest([entry()])),
          'cypress/e2e/__image_snapshots__/home_#0.actual.png': png('actual'),
        }),
      ),
    });
    if (loaded.kind !== 'loaded') throw new Error('expected a loaded run');
    const now = 1_700_000_000_000;
    const urls = imageUrlsFor(
      loaded,
      loc,
      DEFAULT_CONFIG,
      env,
      now,
    )(must(loaded.run.entries[0]));
    expect(Object.keys(urls ?? {})).toEqual(['actual']);
    const token = must(must(urls).actual).replace(
      'https://vr.example.test/img/',
      '',
    );
    expect(verifyImageToken(token, env.imageUrlSecret, now)).toMatchObject({
      i: 1,
      o: 'o',
      r: 'r',
      run: 555,
      a: 9,
      p: 'cypress/e2e/__image_snapshots__/home_#0.actual.png',
      e: now / 1000 + 3600, // capped by the server, not the 14 days from the config
    });
    expect(
      imageUrlsFor(
        loaded,
        loc,
        { ...DEFAULT_CONFIG, images: false },
        env,
      )(must(loaded.run.entries[0])),
    ).toBeNull();
  });
});

describe('resolveImage', () => {
  it('re-downloads a swept artifact and reports expired ones', async () => {
    const env = await testEnv();
    const ref = {
      i: 1,
      o: 'o',
      r: 'r',
      run: 555,
      a: 9,
      p: 'cypress/e2e/__image_snapshots__/home_#0.png',
      e: 0,
    };
    nock(API)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .reply(302, '', { location: 'https://blob.example.test/9.zip' });
    const resolved = await resolveImage(octokit, ref, env, {
      fetchImpl: fetchZip(failingArtifactZip()),
    });
    expect(resolved && 'file' in resolved).toBe(true);
    if (resolved && 'file' in resolved)
      expect(await readFile(resolved.file)).toEqual(png('baseline'));
    expect(
      await resolveImage(octokit, { ...ref, p: 'nope.png' }, env),
    ).toBeNull();

    nock(API)
      .get('/repos/o/r/actions/artifacts/10/zip')
      .reply(410, { message: 'Gone' });
    expect(await resolveImage(octokit, { ...ref, a: 10 }, env)).toEqual({
      expired: true,
    });

    nock(API)
      .get('/repos/o/r/actions/artifacts/11/zip')
      .reply(500, { message: 'boom' });
    await expect(
      resolveImage(octokit, { ...ref, a: 11 }, env),
    ).rejects.toThrow();
  });
});

describe('download cap', () => {
  const cacheMisses = (count: number) => {
    nock(API)
      .persist()
      .get(/\/repos\/o\/r\/actions\/artifacts\/\d+\/zip/)
      .reply(302, '', { location: 'https://blob.example.test/x.zip' });
    let running = 0;
    let peak = 0;
    const zip = fetchZip(failingArtifactZip());
    const fetchImpl: typeof zip = async (...args) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((done) => setTimeout(done, 20));
      running -= 1;
      return zip(...args);
    };
    return {
      fetchImpl,
      peak: () => peak,
      ids: Array.from({ length: count }, (_, i) => 100 + i),
    };
  };

  it('never runs more than the cap of downloads and lets the rest wait', async () => {
    const env = await testEnv({ MAX_CONCURRENT_DOWNLOADS: '2' });
    const misses = cacheMisses(7);
    const results = await Promise.all(
      misses.ids.map((id) =>
        ensureArtifact(octokit, loc, { id }, env, {
          fetchImpl: misses.fetchImpl,
        }),
      ),
    );
    expect(results).toHaveLength(7);
    expect(misses.peak()).toBe(2);
  });

  it('keeps cache hits independent of the cap', async () => {
    const env = await testEnv({ MAX_CONCURRENT_DOWNLOADS: '1' });
    const misses = cacheMisses(1);
    await ensureArtifact(octokit, loc, { id: 100 }, env, {
      fetchImpl: misses.fetchImpl,
    });
    // a slow download holds the only slot; the cached artifact is still served
    const slow = ensureArtifact(octokit, loc, { id: 101 }, env, {
      fetchImpl: misses.fetchImpl,
    });
    const hit = await ensureArtifact(octokit, loc, { id: 100 }, env, {
      fetchImpl: () => Promise.reject(new Error('must not download')),
    });
    expect(hit.size).toBeGreaterThan(0);
    await slow;
  });

  it('answers busy once the queue is full when asked to reject', async () => {
    const env = await testEnv({
      MAX_CONCURRENT_DOWNLOADS: '1',
      MAX_DOWNLOAD_QUEUE: '1',
    });
    const misses = cacheMisses(3);
    const [a, b, c] = misses.ids as [number, number, number];
    // the first download holds the only slot until the test lets it go, so the outcome does not
    // depend on how long the other calls need (file system timing) to reach the gate
    let holding = false;
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const first = ensureArtifact(octokit, loc, { id: a }, env, {
      fetchImpl: async (...args) => {
        holding = true;
        await held;
        return misses.fetchImpl(...args);
      },
    });
    await vi.waitFor(() => expect(holding).toBe(true));
    const settle = (call: Promise<unknown>) =>
      call.then(
        () => null,
        (e: unknown) => e,
      );
    const second = settle(
      ensureArtifact(octokit, loc, { id: b }, env, {
        fetchImpl: misses.fetchImpl,
        rejectWhenBusy: true,
      }),
    );
    const third = settle(
      ensureArtifact(octokit, loc, { id: c }, env, {
        fetchImpl: misses.fetchImpl,
        rejectWhenBusy: true,
      }),
    );
    // one of the two waits in the queue, the other is turned away, and only that one settles now
    const error = await Promise.race([second, third]);
    expect(isBusyError(error)).toBe(true);
    letGo();
    await Promise.all([first, second, third]);
  });
});
