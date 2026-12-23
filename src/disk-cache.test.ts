import { existsSync } from 'node:fs';
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cacheDirFor,
  cacheUsage,
  cleanupPartial,
  evictToFit,
  INDEX_FILE,
  sweepCache,
  tmpDirFor,
} from './disk-cache.js';
import { tmpDir } from './test-utils.js';

const ref = { i: 1, o: 'o', r: 'r', run: 1, a: 1 };

const artifact = async (
  root: string,
  a: number,
  bytes: number,
  { ageMinutes = 0, complete = true } = {},
) => {
  const dir = cacheDirFor(root, { ...ref, a });
  await mkdir(path.join(dir, 'content'), { recursive: true });
  await writeFile(path.join(dir, 'content', 'x.png'), Buffer.alloc(bytes));
  if (complete) await writeFile(path.join(dir, INDEX_FILE), '{}');
  const when = new Date(Date.now() - ageMinutes * 60_000);
  await utimes(dir, when, when);
  return dir;
};

describe('evictToFit', () => {
  it('removes the oldest artifacts first until the cache fits', async () => {
    const root = await tmpDir();
    const oldest = await artifact(root, 1, 400, { ageMinutes: 30 });
    const middle = await artifact(root, 2, 400, { ageMinutes: 20 });
    const newest = await artifact(root, 3, 400, { ageMinutes: 10 });
    const left = await evictToFit(root, 1000, new Set());
    expect(existsSync(oldest)).toBe(false);
    expect(existsSync(middle)).toBe(true);
    expect(existsSync(newest)).toBe(true);
    expect(left).toBeLessThanOrEqual(1000);
  });

  it('counts downloads in progress against the cap and never removes them', async () => {
    const root = await tmpDir();
    await mkdir(tmpDirFor(root), { recursive: true });
    await writeFile(path.join(tmpDirFor(root), 'x.zip'), Buffer.alloc(700));
    const old = await artifact(root, 1, 400, { ageMinutes: 30 });
    const left = await evictToFit(root, 1000, new Set());
    expect(existsSync(old)).toBe(false);
    expect(existsSync(path.join(tmpDirFor(root), 'x.zip'))).toBe(true);
    expect(left).toBe(700);
  });

  it('spares protected directories, even if that leaves the cache over the cap', async () => {
    const root = await tmpDir();
    const keep = await artifact(root, 1, 900, { ageMinutes: 30 });
    const left = await evictToFit(root, 100, new Set([keep]));
    expect(existsSync(keep)).toBe(true);
    expect(left).toBeGreaterThan(100);
  });
});

describe('sweepCache', () => {
  it('removes expired artifacts and, above the cap, the oldest of the rest', async () => {
    const root = await tmpDir();
    const expired = await artifact(root, 1, 100, { ageMinutes: 24 * 60 + 5 });
    const old = await artifact(root, 2, 600, { ageMinutes: 30 });
    const fresh = await artifact(root, 3, 600, { ageMinutes: 1 });
    const { removed } = await sweepCache(root, {
      ttlMs: 24 * 3600_000,
      maxBytes: 1000,
    });
    expect(removed).toBe(2);
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('spares directories that are being downloaded', async () => {
    const root = await tmpDir();
    const busy = await artifact(root, 1, 900, { ageMinutes: 24 * 60 + 5 });
    await sweepCache(root, {
      ttlMs: 3600_000,
      maxBytes: 10,
      protect: () => new Set([busy]),
    });
    expect(existsSync(busy)).toBe(true);
  });

  it('does not follow a symlink out of the cache', async () => {
    const root = await tmpDir();
    const outside = await tmpDir();
    await writeFile(path.join(outside, 'precious.txt'), 'keep me');
    await mkdir(path.join(root, '1', 'o', 'r', '1'), { recursive: true });
    await symlink(outside, path.join(root, '1', 'o', 'r', '1', '9'));
    await sweepCache(root, { ttlMs: 0, maxBytes: 0, now: Date.now() + 1e6 });
    expect(existsSync(path.join(outside, 'precious.txt'))).toBe(true);
    expect((await cacheUsage(root)).totalBytes).toBe(0);
  });
});

describe('cleanupPartial', () => {
  it('removes downloads in progress, artifacts without an index and stray zips, and keeps complete artifacts', async () => {
    const root = await tmpDir();
    await mkdir(tmpDirFor(root), { recursive: true });
    await writeFile(path.join(tmpDirFor(root), 'half.zip'), 'xx');
    const partial = await artifact(root, 1, 50, { complete: false });
    const done = await artifact(root, 2, 50);
    const stray = `${cacheDirFor(root, { ...ref, a: 3 })}.abc.zip`;
    await writeFile(stray, 'zz');
    const removed = await cleanupPartial(root);
    expect(removed).toBe(2);
    expect(existsSync(tmpDirFor(root))).toBe(false);
    expect(existsSync(partial)).toBe(false);
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(done)).toBe(true);
  });

  it('is fine with a cache directory that does not exist yet', async () => {
    expect(await cleanupPartial('/does/not/exist/at/all')).toBe(0);
  });
});
