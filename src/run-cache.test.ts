import type { ProbotOctokit } from 'probot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { zipSync } from 'fflate';
import { ArtifactTooLargeError, type FetchLike } from './artifacts.js';
import { artifactCacheFor, ensureArtifact, resolveImage } from './run.js';
import { fetchZip, testEnv, zipOf } from './test-utils.js';

/** Records every call into node:fs and node:fs/promises made through the mocked modules. */
const fsCalls = vi.hoisted(() => ({ names: [] as string[] }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...Object.fromEntries(
      Object.entries(actual).map(([name, value]) => [
        name,
        typeof value === 'function'
          ? (...args: unknown[]) => {
              fsCalls.names.push(`fs.${name}`);
              return (value as (...a: unknown[]) => unknown)(...args);
            }
          : value,
      ]),
    ),
    default: actual,
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === 'function'
        ? (...args: unknown[]) => {
            fsCalls.names.push(`fs/promises.${name}`);
            return (value as (...a: unknown[]) => unknown)(...args);
          }
        : value,
    ]),
  );
});

afterEach(() => {
  fsCalls.names.length = 0;
});

const loc = { installationId: 1, owner: 'o', repo: 'r', runId: 2 };
const ref = {
  i: 1,
  o: 'o',
  r: 'r',
  run: 2,
  a: 3,
  p: 'shots/a.actual.png',
  e: 0,
};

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

describe('artifact content never touches the filesystem (regression for the on-disk index forgery)', () => {
  it('treats a zip entry named like the old cache index as plain data (poc)', async () => {
    const env = await testEnv();
    const forged = JSON.stringify({
      'shots/a.actual.png': { size: 10, path: '../../../../etc/passwd' },
    });
    const zip = zipOf({
      '.index.json': forged,
      'index-v2.json': forged,
      'shots/a.actual.png': 'x',
    });
    const { octokit } = redirectingOctokit();
    const result = await resolveImage(octokit, ref, env, {
      fetchImpl: fetchZip(zip),
    });
    expect(result).toEqual({ data: Buffer.from('x') });
    expect(fsCalls.names).toEqual([]);
  });

  it('refuses a corrupt zip and caches nothing, so the next request downloads again', async () => {
    const env = await testEnv();
    const noise = Buffer.from(
      Array.from({ length: 20000 }, (_, i) => (i * 7919) % 251),
    );
    const zip = Buffer.from(
      zipSync({
        'shots/a.actual.png': [Buffer.from('x'), { level: 0 }],
        'z.png': [noise, { level: 6 }],
      }),
    );
    zip.fill(
      0xff,
      zip.indexOf(Buffer.from('z.png')) + 5,
      zip.indexOf(Buffer.from('z.png')) + 45,
    );
    const { octokit, downloadArtifact } = redirectingOctokit();
    await expect(
      resolveImage(octokit, ref, env, { fetchImpl: fetchZip(zip) }),
    ).rejects.toThrow();
    expect(artifactCacheFor(env).size()).toBe(0);

    const good = await resolveImage(octokit, ref, env, {
      fetchImpl: fetchZip(zipOf({ 'shots/a.actual.png': 'x' })),
    });
    expect(good).toEqual({ data: Buffer.from('x') });
    expect(downloadArtifact).toHaveBeenCalledTimes(2);
    expect(fsCalls.names).toEqual([]);
  });

  it.each([
    '..hidden.png',
    '%2e%2e%2fescape.png',
    '~root/escape.png',
    'a//b.png',
    '.../x.png',
    '__proto__.png',
  ])(
    'keeps the odd but valid entry name %s as an inert map key',
    async (name) => {
      const env = await testEnv();
      const { octokit } = redirectingOctokit();
      const files = await ensureArtifact(octokit, loc, { id: 3 }, env, {
        fetchImpl: fetchZip(zipOf({ [name]: 'ok' })),
      });
      expect([...files.keys()]).toEqual([name]);
      expect(files.get(name)).toEqual(Buffer.from('ok'));
      expect(fsCalls.names).toEqual([]);
    },
  );

  it.each(['../escape.png', '/abs.png', 'a/../../escape.png', 'C:/x.png'])(
    'rejects an archive with the traversal name %s and keeps nothing',
    async (name) => {
      const env = await testEnv();
      const { octokit } = redirectingOctokit();
      await expect(
        ensureArtifact(octokit, loc, { id: 3 }, env, {
          fetchImpl: fetchZip(zipOf({ [name]: 'x', 'ok.png': 'ok' })),
        }),
      ).rejects.toThrow();
      expect(artifactCacheFor(env).size()).toBe(0);
      expect(fsCalls.names).toEqual([]);
    },
  );

  it('answers a link whose path climbs out of the artifact with not found', async () => {
    const env = await testEnv();
    const { octokit } = redirectingOctokit();
    const zip = zipOf({ 'shots/a.actual.png': 'x' });
    for (const p of [
      '../../etc/passwd',
      '/etc/passwd',
      'shots/../shots/a.actual.png',
    ]) {
      expect(
        await resolveImage(octokit, { ...ref, p }, env, {
          fetchImpl: fetchZip(zip),
        }),
      ).toBeNull();
    }
  });

  it('drops a file over MAX_FILE_BYTES and keeps the rest', async () => {
    const env = await testEnv({ MAX_FILE_BYTES: '10' });
    const { octokit } = redirectingOctokit();
    const files = await ensureArtifact(octokit, loc, { id: 3 }, env, {
      fetchImpl: fetchZip(
        zipOf({ 'big.png': Buffer.alloc(11), 'small.png': Buffer.alloc(10) }),
      ),
    });
    expect([...files.keys()]).toEqual(['small.png']);
  });

  it('rejects an artifact over MAX_ARTIFACT_BYTES while downloading, with or without a length header', async () => {
    const env = await testEnv({ MAX_ARTIFACT_BYTES: '100' });
    const zip = zipOf({ 'a.png': Buffer.alloc(500, 7) });
    expect(zip.length).toBeGreaterThan(100);
    const { octokit } = redirectingOctokit();
    for (const contentLength of [true, false]) {
      await expect(
        ensureArtifact(octokit, loc, { id: 3 }, env, {
          fetchImpl: fetchZip(zip, { contentLength }),
        }),
      ).rejects.toBeInstanceOf(ArtifactTooLargeError);
    }
    // for an image request this is a plain not found, and nothing was kept
    expect(
      await resolveImage(octokit, ref, env, { fetchImpl: fetchZip(zip) }),
    ).toBeNull();
    expect(artifactCacheFor(env).size()).toBe(0);
    expect(fsCalls.names).toEqual([]);
  });

  it('rejects an artifact whose kept files add up to more than MAX_ARTIFACT_BYTES', async () => {
    const env = await testEnv({ MAX_ARTIFACT_BYTES: '1000' });
    // compresses to far less than 1000 bytes but inflates to 2000
    const zip = zipOf({
      'a.png': Buffer.alloc(1000),
      'b.png': Buffer.alloc(1000),
    });
    expect(zip.length).toBeLessThan(1000);
    const { octokit } = redirectingOctokit();
    await expect(
      ensureArtifact(octokit, loc, { id: 3 }, env, {
        fetchImpl: fetchZip(zip),
      }),
    ).rejects.toBeInstanceOf(ArtifactTooLargeError);
  });
});

describe('after a restart or an eviction', () => {
  it('serves a link by downloading the artifact again on a cache miss', async () => {
    const zip = zipOf({ 'shots/a.actual.png': 'x' });
    const { octokit, downloadArtifact } = redirectingOctokit();
    const fetchImpl = vi.fn(fetchZip(zip)) as unknown as FetchLike;

    const before = await testEnv();
    expect(await resolveImage(octokit, ref, before, { fetchImpl })).toEqual({
      data: Buffer.from('x'),
    });
    // served from memory: no second download
    await resolveImage(octokit, ref, before, { fetchImpl });
    expect(downloadArtifact).toHaveBeenCalledTimes(1);

    // a restart is a new process with an empty cache; the same env values, the same link
    const after = await testEnv();
    expect(artifactCacheFor(after).size()).toBe(0);
    expect(await resolveImage(octokit, ref, after, { fetchImpl })).toEqual({
      data: Buffer.from('x'),
    });
    expect(downloadArtifact).toHaveBeenCalledTimes(2);
    expect(fsCalls.names).toEqual([]);
  });

  it('reports an artifact GitHub no longer has as expired after a restart', async () => {
    const env = await testEnv();
    const downloadArtifact = vi.fn(async () => {
      throw Object.assign(new Error('Gone'), { status: 410 });
    });
    const octokit = {
      rest: { actions: { downloadArtifact } },
    } as unknown as ProbotOctokit;
    expect(await resolveImage(octokit, ref, env)).toEqual({ expired: true });
  });

  it('downloads again once the entry is older than CACHE_TTL_HOURS', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const env = await testEnv({
        CACHE_TTL_HOURS: '1',
        IMAGE_URL_TTL_HOURS: '336',
      });
      const { octokit, downloadArtifact } = redirectingOctokit();
      const fetchImpl = fetchZip(zipOf({ 'shots/a.actual.png': 'x' }));
      await resolveImage(octokit, ref, env, { fetchImpl });
      vi.advanceTimersByTime(59 * 60_000);
      await resolveImage(octokit, ref, env, { fetchImpl });
      expect(downloadArtifact).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2 * 60_000);
      await resolveImage(octokit, ref, env, { fetchImpl });
      expect(downloadArtifact).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts the least recently used artifact when CACHE_MAX_BYTES is reached', async () => {
    const env = await testEnv({ CACHE_MAX_BYTES: '25' });
    const { octokit, downloadArtifact } = redirectingOctokit();
    const fetchImpl = fetchZip(zipOf({ 'a.png': Buffer.alloc(10, 1) }));
    for (const id of [1, 2, 3]) {
      await ensureArtifact(octokit, loc, { id }, env, { fetchImpl });
    }
    expect(artifactCacheFor(env).bytes()).toBe(20);
    expect(downloadArtifact).toHaveBeenCalledTimes(3);
    await ensureArtifact(octokit, loc, { id: 3 }, env, { fetchImpl });
    expect(downloadArtifact).toHaveBeenCalledTimes(3);
    await ensureArtifact(octokit, loc, { id: 1 }, env, { fetchImpl });
    expect(downloadArtifact).toHaveBeenCalledTimes(4);
  });
});

describe('re-download amplification stays bounded when the cache is shorter than the link', () => {
  it('shares one download between many concurrent requests for an uncached artifact', async () => {
    const env = await testEnv({ CACHE_TTL_HOURS: '0' });
    const { octokit, downloadArtifact } = redirectingOctokit();
    const fetchImpl = vi.fn(
      fetchZip(zipOf({ 'shots/a.actual.png': 'x' })),
    ) as unknown as FetchLike;
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        resolveImage(octokit, ref, env, { fetchImpl }),
      ),
    );
    expect(downloadArtifact).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    for (const r of results) expect(r).toEqual({ data: Buffer.from('x') });
    // CACHE_TTL_HOURS=0 keeps nothing
    expect(artifactCacheFor(env).size()).toBe(0);
  });

  it('never runs more than MAX_CONCURRENT_DOWNLOADS downloads and answers busy beyond the queue', async () => {
    const env = await testEnv({
      CACHE_TTL_HOURS: '0',
      MAX_CONCURRENT_DOWNLOADS: '2',
      MAX_DOWNLOAD_QUEUE: '3',
    });
    const { octokit } = redirectingOctokit();
    let running = 0;
    let peak = 0;
    let started = 0;
    const zip = fetchZip(zipOf({ 'shots/a.actual.png': 'x' }));
    const fetchImpl: FetchLike = async (...args) => {
      started += 1;
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((done) => setTimeout(done, 20));
      running -= 1;
      return zip(...args);
    };
    // 20 distinct artifacts at once: 2 run, 3 wait, 15 are turned away
    const outcomes = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        resolveImage(octokit, { ...ref, a: 100 + i }, env, { fetchImpl }),
      ),
    );
    expect(peak).toBe(2);
    expect(started).toBe(5);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(5);
    expect(
      outcomes.filter(
        (o) => o.status === 'rejected' && (o.reason as { busy?: boolean }).busy,
      ),
    ).toHaveLength(15);
  });
});
