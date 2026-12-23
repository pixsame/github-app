import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { ProbotOctokit } from 'probot';
import { describe, expect, it, vi } from 'vitest';
import { ArtifactTooLargeError, type FetchLike } from './artifacts.js';
import { cacheDirFor } from './disk-cache.js';
import { ensureArtifact, resolveImage } from './run.js';
import { fetchZip, testEnv, tmpDir, zipOf } from './test-utils.js';
import { zipSync } from 'fflate';

const loc = { installationId: 1, owner: 'o', repo: 'r', runId: 2 };

const redirectingOctokit = () => {
  const downloadArtifact = vi.fn(async () => ({
    status: 302,
    headers: { location: 'https://example.com/a.zip' },
  }));
  return {
    downloadArtifact,
    octokit: {
      rest: { actions: { downloadArtifact } },
    } as unknown as ProbotOctokit,
  };
};

const dirOf = (cacheDir: string) =>
  cacheDirFor(cacheDir, { i: 1, o: 'o', r: 'r', run: 2, a: 3 });

const forgedIndex = (dir: string, secret: string) =>
  JSON.stringify({
    'shots/a.actual.png': {
      size: 1,
      path: path.relative(path.join(dir, 'content'), secret),
    },
  });

describe('ensureArtifact cache index', () => {
  it('does not trust a zip entry named .index.json after a failed extraction (poc)', async () => {
    const env = await testEnv();
    const dir = dirOf(env.cacheDir);
    const secret = path.join(await tmpDir(), 'secret.txt');
    await writeFile(secret, 'TOP-SECRET');
    const noise = Buffer.from(
      Array.from({ length: 20000 }, (_, i) => (i * 7919) % 251),
    );
    const zip = Buffer.from(
      zipSync({
        '.index.json': [Buffer.from(forgedIndex(dir, secret)), { level: 0 }],
        'index-v2.json': [Buffer.from(forgedIndex(dir, secret)), { level: 0 }],
        'z.png': [noise, { level: 6 }],
      }),
    );
    // corrupt the deflate stream so extraction fails after the first entries
    zip.fill(
      0xff,
      zip.indexOf(Buffer.from('z.png')) + 5,
      zip.indexOf(Buffer.from('z.png')) + 45,
    );
    const { octokit } = redirectingOctokit();
    await expect(
      ensureArtifact(octokit, loc, { id: 3 }, env, {
        fetchImpl: fetchZip(zip),
      }),
    ).rejects.toThrow();
    expect(existsSync(dir)).toBe(false);

    const result = await resolveImage(
      octokit,
      { i: 1, o: 'o', r: 'r', run: 2, a: 3, p: 'shots/a.actual.png', e: 0 },
      env,
      { fetchImpl: fetchZip(zip) },
    ).catch(() => 'refetched');
    expect(result).toBe('refetched');
  });

  it('never lets a concurrent reader see a zip-supplied index (poc race)', async () => {
    const env = await testEnv();
    const dir = dirOf(env.cacheDir);
    const secret = path.join(await tmpDir(), 'secret.txt');
    await writeFile(secret, 'TOP-SECRET');
    const entries: Record<string, Uint8Array> = {
      '.index.json': Buffer.from(forgedIndex(dir, secret)),
      'shots/a.actual.png': Buffer.from('x'),
    };
    for (let i = 0; i < 4; i++)
      entries[`pad${i}.png`] = Buffer.alloc(5e6, i + 1);
    const zip = zipOf(entries as Record<string, Buffer>);
    const { octokit } = redirectingOctokit();
    const ref = {
      i: 1,
      o: 'o',
      r: 'r',
      run: 2,
      a: 3,
      p: 'shots/a.actual.png',
      e: 0,
    };
    const first = resolveImage(octokit, ref, env, { fetchImpl: fetchZip(zip) });
    // poll the cache while the extraction runs: nothing outside the cache dir may ever be indexed
    const seen: string[] = [];
    let done = false;
    const watcher = (async () => {
      while (!done) {
        const idx = await readFile(
          path.join(dir, 'index-v2.json'),
          'utf8',
        ).catch(() => null);
        if (idx) seen.push(idx);
        await new Promise((r) => setTimeout(r, 1));
      }
    })();
    const second = await resolveImage(octokit, ref, env, {
      fetchImpl: fetchZip(zip),
    });
    const firstResult = await first;
    done = true;
    await watcher;
    for (const r of [firstResult, second]) {
      expect(r).toHaveProperty('file');
      const file = (r as { file: string }).file;
      expect(file.startsWith(path.join(dir, 'content'))).toBe(true);
      expect(await readFile(file, 'utf8')).toBe('x');
    }
    for (const idx of seen) expect(idx).not.toContain('..');
  });

  it('treats an index with paths outside the directory as a cache miss', async () => {
    const env = await testEnv();
    const dir = dirOf(env.cacheDir);
    const secret = path.join(await tmpDir(), 'secret.txt');
    await writeFile(secret, 'TOP-SECRET');
    await mkdir(path.join(dir, 'content'), { recursive: true });
    await writeFile(path.join(dir, 'index-v2.json'), forgedIndex(dir, secret));
    const { octokit, downloadArtifact } = redirectingOctokit();
    const files = await ensureArtifact(octokit, loc, { id: 3 }, env, {
      fetchImpl: fetchZip(zipOf({ 'a.png': Buffer.from('ok') })),
    });
    expect(downloadArtifact).toHaveBeenCalledTimes(1);
    expect([...files.keys()]).toEqual(['a.png']);
  });

  it('treats a malformed index as a cache miss', async () => {
    const env = await testEnv();
    const dir = dirOf(env.cacheDir);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'index-v2.json'), '{"a.png":{"size":"x"}}');
    const { octokit, downloadArtifact } = redirectingOctokit();
    await ensureArtifact(octokit, loc, { id: 3 }, env, {
      fetchImpl: fetchZip(zipOf({ 'a.png': Buffer.from('ok') })),
    });
    expect(downloadArtifact).toHaveBeenCalledTimes(1);
  });

  it('leaves no temp files after a successful extraction', async () => {
    const env = await testEnv();
    const { octokit } = redirectingOctokit();
    await ensureArtifact(octokit, loc, { id: 3 }, env, {
      fetchImpl: fetchZip(zipOf({ 'a.png': Buffer.from('ok') })),
    });
    const dir = dirOf(env.cacheDir);
    expect((await readdir(dir)).sort()).toEqual(['content', 'index-v2.json']);
    expect(
      (await readdir(path.dirname(dir))).filter((n) => n.endsWith('.zip')),
    ).toEqual([]);
    expect(await readdir(path.join(env.cacheDir, '.tmp'))).toEqual([]);
  });

  it('shares one download between concurrent calls', async () => {
    const env = await testEnv();
    const { octokit, downloadArtifact } = redirectingOctokit();
    const zip = zipOf({ 'a.png': Buffer.from('ok') });
    const fetchImpl = vi.fn(fetchZip(zip)) as unknown as FetchLike;
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        ensureArtifact(octokit, loc, { id: 3 }, env, { fetchImpl }),
      ),
    );
    expect(downloadArtifact).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    for (const files of results) expect([...files.keys()]).toEqual(['a.png']);
  });
});

/** Every file below `root`, to prove nothing is left behind. */
const filesBelow = async (root: string): Promise<string[]> =>
  (
    await readdir(root, { recursive: true, withFileTypes: true }).catch(
      () => [],
    )
  )
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));

/** Incompressible bytes, so a zip is about as big as its content. */
const noise = (length: number) => randomBytes(length);

describe('the cache cap', () => {
  const at = (n: number) => ({ ...loc, runId: n });

  const fill = async (
    env: Awaited<ReturnType<typeof testEnv>>,
    octokit: ProbotOctokit,
    runId: number,
    bytes: number,
  ) =>
    ensureArtifact(octokit, at(runId), { id: 3 }, env, {
      fetchImpl: fetchZip(zipOf({ 'a.png': noise(bytes) })),
    });

  const dirOfRun = (env: { cacheDir: string }, runId: number) =>
    cacheDirFor(env.cacheDir, { i: 1, o: 'o', r: 'r', run: runId, a: 3 });

  it('evicts the oldest artifacts first when a new one would exceed the cap', async () => {
    const env = await testEnv({
      CACHE_MAX_BYTES: '30000',
      MAX_ARTIFACT_BYTES: '15000',
    });
    const { octokit } = redirectingOctokit();
    for (const run of [1, 2, 3]) {
      await fill(env, octokit, run, 9000);
      // distinct mtimes: the oldest is judged by when it was written
      const old = new Date(Date.now() - (10 - run) * 60_000);
      await utimes(dirOfRun(env, run), old, old);
    }
    await fill(env, octokit, 4, 9000);
    await fill(env, octokit, 5, 9000);
    expect(existsSync(dirOfRun(env, 1))).toBe(false);
    expect(existsSync(dirOfRun(env, 2))).toBe(false);
    expect(existsSync(dirOfRun(env, 3))).toBe(true);
    expect(existsSync(dirOfRun(env, 4))).toBe(true);
    expect(existsSync(dirOfRun(env, 5))).toBe(true);
    let bytes = 0;
    for (const f of await filesBelow(env.cacheDir))
      bytes += (await stat(f)).size;
    expect(bytes).toBeLessThanOrEqual(30000);
  });

  it('stays under the cap across many artifacts', async () => {
    const env = await testEnv({
      CACHE_MAX_BYTES: '60000',
      MAX_ARTIFACT_BYTES: '20000',
    });
    const { octokit } = redirectingOctokit();
    for (let run = 1; run <= 25; run++) {
      await fill(env, octokit, run, 7000 + run * 10);
      let bytes = 0;
      for (const f of await filesBelow(env.cacheDir)) {
        bytes += (await stat(f)).size;
      }
      expect(bytes).toBeLessThanOrEqual(60000);
    }
    expect(existsSync(dirOfRun(env, 25))).toBe(true);
    expect(existsSync(dirOfRun(env, 1))).toBe(false);
  });

  it('makes room for the announced zip size before the first byte is written', async () => {
    const env = await testEnv({
      CACHE_MAX_BYTES: '30000',
      MAX_ARTIFACT_BYTES: '15000',
    });
    const { octokit } = redirectingOctokit();
    for (const run of [1, 2, 3]) {
      await fill(env, octokit, run, 9000);
      const old = new Date(Date.now() - (10 - run) * 60_000);
      await utimes(dirOfRun(env, run), old, old);
    }
    const zip = zipOf({ 'a.png': noise(9000) });
    let oldestWasThereMidDownload: boolean | undefined;
    let sent = false;
    const streaming: FetchLike = async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => String(zip.length) },
        body: new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array(zip.subarray(0, 4500)));
              return;
            }
            // the zip is half in: the cache must already have made room for all of it
            await new Promise((resolve) => setTimeout(resolve, 50));
            oldestWasThereMidDownload = existsSync(dirOfRun(env, 1));
            controller.enqueue(new Uint8Array(zip.subarray(4500)));
            controller.close();
          },
        }),
      }) as unknown as Awaited<ReturnType<FetchLike>>;
    await ensureArtifact(octokit, at(4), { id: 3 }, env, {
      fetchImpl: streaming,
    });
    expect(oldestWasThereMidDownload).toBe(false);
    expect(existsSync(dirOfRun(env, 4))).toBe(true);
  });

  it('refuses an artifact that cannot fit beside downloads in progress, and leaves nothing of it', async () => {
    const env = await testEnv({ CACHE_MAX_BYTES: '10000' });
    // another download holds 8000 bytes right now; it cannot be evicted
    const other = path.join(env.cacheDir, '.tmp', 'other.zip');
    await mkdir(path.dirname(other), { recursive: true });
    await writeFile(other, Buffer.alloc(8000));
    const { octokit } = redirectingOctokit();
    await expect(fill(env, octokit, 1, 2500)).rejects.toBeInstanceOf(
      ArtifactTooLargeError,
    );
    expect(await filesBelow(env.cacheDir)).toEqual([other]);
  });

  it('refuses an artifact over MAX_ARTIFACT_BYTES (announced size) without leaving files', async () => {
    const env = await testEnv({
      CACHE_MAX_BYTES: '100000',
      MAX_ARTIFACT_BYTES: '5000',
    });
    const { octokit } = redirectingOctokit();
    await expect(fill(env, octokit, 1, 9000)).rejects.toBeInstanceOf(
      ArtifactTooLargeError,
    );
    expect(await filesBelow(env.cacheDir)).toEqual([]);
  });

  it('refuses an artifact over MAX_ARTIFACT_BYTES while streaming (no content-length) without leaving files', async () => {
    const env = await testEnv({
      CACHE_MAX_BYTES: '100000',
      MAX_ARTIFACT_BYTES: '5000',
    });
    const { octokit } = redirectingOctokit();
    await expect(
      ensureArtifact(octokit, at(1), { id: 3 }, env, {
        fetchImpl: fetchZip(zipOf({ 'a.png': noise(9000) }), {
          contentLength: false,
        }),
      }),
    ).rejects.toBeInstanceOf(ArtifactTooLargeError);
    expect(await filesBelow(env.cacheDir)).toEqual([]);
  });

  it('refuses a zip whose content is larger than MAX_ARTIFACT_BYTES without leaving files', async () => {
    const env = await testEnv({
      CACHE_MAX_BYTES: '4000000',
      MAX_ARTIFACT_BYTES: '20000',
      MAX_FILE_BYTES: '20000',
    });
    const { octokit } = redirectingOctokit();
    // compresses to a few hundred bytes, expands to 3 x 15000
    const zero = Buffer.alloc(15000);
    await expect(
      ensureArtifact(octokit, at(1), { id: 3 }, env, {
        fetchImpl: fetchZip(
          zipOf({ 'a.png': zero, 'b.png': zero, 'c.png': zero }),
        ),
      }),
    ).rejects.toBeInstanceOf(ArtifactTooLargeError);
    expect(await filesBelow(env.cacheDir)).toEqual([]);
  });

  it('leaves no partial files when the download breaks half way', async () => {
    const env = await testEnv();
    const { octokit } = redirectingOctokit();
    const zip = zipOf({ 'a.png': noise(9000) });
    const broken: FetchLike = async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(zip.subarray(0, 4000)));
          },
          pull() {
            throw new Error('connection reset');
          },
        }),
      }) as unknown as Awaited<ReturnType<FetchLike>>;
    await expect(
      ensureArtifact(octokit, at(1), { id: 3 }, env, { fetchImpl: broken }),
    ).rejects.toThrow();
    expect(await filesBelow(env.cacheDir)).toEqual([]);
  });

  it('does not let a second download evict the one in flight', async () => {
    const env = await testEnv({
      CACHE_MAX_BYTES: '30000',
      MAX_ARTIFACT_BYTES: '14000',
      MAX_CONCURRENT_DOWNLOADS: '2',
    });
    const { octokit } = redirectingOctokit();
    const results = await Promise.allSettled(
      [1, 2, 3].map((run) => fill(env, octokit, run, 9000)),
    );
    // whatever finished is intact: a published artifact always has its index and files
    for (const [i, r] of results.entries()) {
      if (r.status !== 'fulfilled') continue;
      const dir = dirOfRun(env, i + 1);
      if (!existsSync(dir)) continue; // evicted after finishing
      expect(existsSync(path.join(dir, 'index-v2.json'))).toBe(true);
    }
    expect(await readdir(path.join(env.cacheDir, '.tmp'))).toEqual([]);
  });
});
