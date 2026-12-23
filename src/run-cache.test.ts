import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProbotOctokit } from 'probot';
import { describe, expect, it, vi } from 'vitest';
import type { FetchLike } from './artifacts.js';
import { cacheDirFor } from './images.js';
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
