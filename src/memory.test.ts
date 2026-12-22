import { randomBytes } from 'node:crypto';
import v8 from 'node:v8';
import vm from 'node:vm';
import type { ProbotOctokit } from 'probot';
import { describe, expect, it, vi } from 'vitest';
import { artifactCacheFor, resolveImage } from './run.js';
import { testEnv, zipOf } from './test-utils.js';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const MiB = 1024 ** 2;
const mib = (bytes: number) => Math.round((bytes / MiB) * 10) / 10;

describe('memory stays under the cache cap while serving many images', () => {
  it('holds at most CACHE_MAX_BYTES of artifacts and releases the rest', async () => {
    const cap = 32 * MiB;
    const env = await testEnv({
      CACHE_MAX_BYTES: String(cap),
      MAX_ARTIFACT_BYTES: String(4 * MiB),
      MAX_CONCURRENT_DOWNLOADS: '2',
    });
    const downloadArtifact = vi.fn(async () => ({
      status: 302,
      headers: { location: 'https://example.com/a.zip' },
    }));
    const octokit = {
      rest: { actions: { downloadArtifact } },
    } as unknown as ProbotOctokit;
    // 1 MiB of incompressible bytes per artifact, so it counts in full against the cap
    const zip = zipOf({ 'shots/a.png': randomBytes(MiB) as Buffer });
    const fetchImpl = async () =>
      new Response(new Uint8Array(zip), {
        headers: { 'content-length': String(zip.length) },
      }) as never;

    gc();
    const start = process.memoryUsage();
    let peakBuffers = start.arrayBuffers;
    let peakBytes = 0;
    const ARTIFACTS = 300;
    for (let batch = 0; batch < ARTIFACTS; batch += 6) {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          resolveImage(
            octokit,
            {
              i: 1,
              o: 'o',
              r: 'r',
              run: 2,
              a: batch + i,
              p: 'shots/a.png',
              e: 0,
            },
            env,
            { fetchImpl },
          ),
        ),
      );
      for (const r of results) expect(r).toHaveProperty('data');
      peakBytes = Math.max(peakBytes, artifactCacheFor(env).bytes());
      peakBuffers = Math.max(peakBuffers, process.memoryUsage().arrayBuffers);
    }
    gc();
    const end = process.memoryUsage();

    // eslint-disable-next-line no-console
    console.log(
      `memory: served ${ARTIFACTS} x 1 MiB artifacts (${ARTIFACTS} MiB) through a ${mib(cap)} MiB cache; ` +
        `cache peak ${mib(peakBytes)} MiB, ${artifactCacheFor(env).size()} held at the end; ` +
        `arrayBuffers start ${mib(start.arrayBuffers)} peak ${mib(peakBuffers)} end ${mib(end.arrayBuffers)} MiB; ` +
        `heapUsed start ${mib(start.heapUsed)} end ${mib(end.heapUsed)} MiB; rss end ${mib(end.rss)} MiB`,
    );
    expect(downloadArtifact).toHaveBeenCalledTimes(ARTIFACTS);
    expect(peakBytes).toBeLessThanOrEqual(cap);
    // after a collection only the cache is left (plus the test's own zip)
    expect(end.arrayBuffers - start.arrayBuffers).toBeLessThanOrEqual(
      cap + 4 * MiB,
    );
  });
});
