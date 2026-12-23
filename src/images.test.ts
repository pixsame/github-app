import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import nock from 'nock';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  clientKeyFor,
  createBusyError,
  createHealthHandler,
  createImageHandler,
  createRateLimiter,
  healthHandler,
  imageUrl,
  PLACEHOLDER_PNG,
  signImageToken,
  verifyImageToken,
} from './images.js';
import { cacheDirFor, sweepCache } from './disk-cache.js';
import { must, png, tmpDir } from './test-utils.js';

const ref = { i: 1, o: 'o', r: 'r', run: 555, a: 9, p: 'shots/a.png' };

// the handler tests below talk to a local http server
beforeAll(() => nock.enableNetConnect(/127\.0\.0\.1/));

describe('image token signature', () => {
  it('is the full 256-bit HMAC (43 base64url characters)', () => {
    const [, signature] = signImageToken(ref, 60, 's').split('.');
    expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('rejects truncated, extended and other-secret signatures', () => {
    const now = 1_700_000_000_000;
    const token = signImageToken(ref, 60, 's', now);
    expect(verifyImageToken(token.slice(0, -11), 's', now)).toBeNull();
    expect(verifyImageToken(`${token}A`, 's', now)).toBeNull();
    expect(verifyImageToken(token, 'other', now)).toBeNull();
  });
});

describe('image tokens', () => {
  it('round-trips and expires', () => {
    const now = 1_700_000_000_000;
    const token = signImageToken(ref, 60, 's', now);
    expect(verifyImageToken(token, 's', now)).toEqual({
      ...ref,
      e: now / 1000 + 60,
    });
    expect(verifyImageToken(token, 's', now + 61_000)).toBeNull();
    expect(imageUrl('https://x.test', token)).toBe(
      `https://x.test/img/${token}`,
    );
  });

  it('rejects tampering and garbage', () => {
    const token = signImageToken(ref, 60, 's');
    const [payload, sig] = token.split('.') as [string, string];
    expect(verifyImageToken(token, 'other')).toBeNull();
    expect(verifyImageToken(`${payload}x.${sig}`, 's')).toBeNull();
    expect(verifyImageToken(`${payload}.${sig}.extra`, 's')).toBeNull();
    expect(verifyImageToken('nope', 's')).toBeNull();
    const forged = Buffer.from('"string"').toString('base64url');
    expect(verifyImageToken(`${forged}.${sig}`, 's')).toBeNull();
  });
});

describe('cacheDirFor', () => {
  it('nests by installation, repo, run and artifact with escaped segments', () => {
    expect(cacheDirFor('/c', { ...ref, o: 'we/ird' })).toBe(
      path.join('/c', '1', 'we%2Fird', 'r', '555', '9'),
    );
  });
});

describe('sweepCache', () => {
  it('removes expired and oversized artifact dirs, oldest first', async () => {
    const root = await tmpDir();
    const mk = async (a: number, ageMs: number, size: number) => {
      const dir = cacheDirFor(root, { ...ref, a });
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'f.png'), Buffer.alloc(size));
      const t = (Date.now() - ageMs) / 1000;
      await utimes(dir, t, t);
      return dir;
    };
    await mk(1, 10 * 3600_000, 10);
    await mk(2, 1000, 100);
    await mk(3, 2000, 100);
    const { removed } = await sweepCache(root, {
      ttlMs: 3600_000,
      maxBytes: 150,
    });
    // artifact 1 expired, then the oldest remaining (3) goes to get under 150 bytes
    expect(removed).toBe(2);
    expect(await sweepCache(root, { ttlMs: 3600_000, maxBytes: 150 })).toEqual({
      removed: 0,
    });
    expect(
      await sweepCache('/does/not/exist', { ttlMs: 1, maxBytes: 1 }),
    ).toEqual({ removed: 0 });
  });
});

describe('rate limiter', () => {
  it('refuses after the burst and recovers with the refill', () => {
    let time = 0;
    const limiter = createRateLimiter({
      perMinute: 60,
      burst: 2,
      now: () => time,
    });
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a')).toEqual({ ok: false, retryAfterSeconds: 1 });
    // other clients have their own bucket
    expect(limiter.take('b')).toEqual({ ok: true });
    time += 1000;
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a').ok).toBe(false);
    time += 10_000;
    // refill never exceeds the burst
    expect(limiter.take('a').ok).toBe(true);
    expect(limiter.take('a').ok).toBe(true);
    expect(limiter.take('a').ok).toBe(false);
  });

  it('stays memory-bounded', () => {
    let time = 0;
    const limiter = createRateLimiter({
      perMinute: 60,
      burst: 2,
      now: () => time,
      maxKeys: 3,
    });
    for (let i = 0; i < 20; i += 1) limiter.take(`c${i}`);
    expect(limiter.size()).toBeLessThanOrEqual(3);
    // idle buckets that have refilled are removed by the periodic cleanup
    time += 120_000;
    limiter.take('late');
    expect(limiter.size()).toBe(1);
  });
});

describe('clientKeyFor', () => {
  const req = (headers: Record<string, string | string[]>) => ({
    headers,
    socket: { remoteAddress: '10.0.0.1' },
  });

  it('uses the socket address and ignores forwarded headers by default', () => {
    expect(clientKeyFor(req({ 'x-forwarded-for': '1.1.1.1' }) as never)).toBe(
      '10.0.0.1',
    );
  });

  it('uses the last hop of the trusted header, falls back when it is unset', () => {
    const forwarded = req({ 'x-forwarded-for': '6.6.6.6, 1.1.1.1 , 2.2.2.2' });
    expect(clientKeyFor(forwarded as never, 'x-forwarded-for')).toBe('2.2.2.2');
    expect(clientKeyFor(req({}) as never, 'x-forwarded-for')).toBe('10.0.0.1');
    expect(
      clientKeyFor(
        req({ 'cf-connecting-ip': '3.3.3.3' }) as never,
        'CF-Connecting-IP',
      ),
    ).toBe('3.3.3.3');
  });
});

describe('image handler', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  const start = async (
    resolve: Parameters<typeof createImageHandler>[0]['resolve'],
    extra: Partial<Parameters<typeof createImageHandler>[0]> = {},
  ) => {
    const handler = createImageHandler({ secret: 's', resolve, ...extra });
    server = createServer((req, res) => {
      void (async () => {
        if (await healthHandler(req, res)) return;
        if (await handler(req, res)) return;
        res.writeHead(404).end();
      })();
    });
    await new Promise<void>((done) => must(server).listen(0, done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it('serves cached files, placeholders and errors', async () => {
    const dir = await tmpDir();
    const file = path.join(dir, 'a.png');
    await writeFile(file, png('cached'));
    const base = await start(async (r) => {
      if (r.p === 'shots/a.png') return { file };
      if (r.p === 'gone.png') return { expired: true };
      return null;
    });
    const token = signImageToken(ref, 60, 's');

    const ok = await fetch(`${base}/img/${token}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(ok.headers.get('x-robots-tag')).toBe('noindex');
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('content-security-policy')).toContain('sandbox');
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(png('cached'));

    const head = await fetch(`${base}/img/${token}`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(
      String(png('cached').length),
    );

    const gone = await fetch(
      `${base}/img/${signImageToken({ ...ref, p: 'gone.png' }, 60, 's')}`,
    );
    expect(gone.status).toBe(410);
    expect(Buffer.from(await gone.arrayBuffer())).toEqual(PLACEHOLDER_PNG);

    expect(
      (
        await fetch(
          `${base}/img/${signImageToken({ ...ref, p: 'x' }, 60, 's')}`,
        )
      ).status,
    ).toBe(404);
    expect((await fetch(`${base}/img/${token}x`)).status).toBe(401);
    expect(
      (await fetch(`${base}/img/${token}`, { method: 'POST' })).status,
    ).toBe(405);
    expect((await fetch(`${base}/other`)).status).toBe(404);

    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');

    const res = { writeHead: () => res, end: vi.fn() };
    await createHealthHandler({ deployedCommit: 'abc1234def' })(
      { url: '/healthz?x' } as never,
      res as never,
    );
    expect(res.end).toHaveBeenCalledWith('ok\ncommit: abc1234def');
  });

  describe('abuse protection', () => {
    const token = () => signImageToken(ref, 60, 's');
    const missing = async () => null;

    it('answers 429 with Retry-After over the limit and recovers after refill', async () => {
      let time = 1_700_000_000_000;
      const base = await start(missing, {
        now: () => time,
        rateLimit: { perMinute: 60, burst: 2 },
      });
      const get = () => fetch(`${base}/img/${token()}`);
      expect((await get()).status).toBe(404);
      expect((await get()).status).toBe(404);
      const limited = await get();
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('1');
      time += 1000;
      expect((await get()).status).toBe(404);
      expect((await get()).status).toBe(429);
    });

    it('does not rate limit when disabled', async () => {
      const base = await start(missing, {
        rateLimit: { perMinute: 0, burst: 1 },
      });
      for (let i = 0; i < 5; i += 1) {
        expect((await fetch(`${base}/img/${token()}`)).status).toBe(404);
      }
    });

    it('ignores a forwarded header unless it is trusted', async () => {
      const call = (base: string, ip: string) =>
        fetch(`${base}/img/${token()}`, { headers: { 'x-forwarded-for': ip } });
      const untrusted = await start(missing, {
        rateLimit: { perMinute: 1, burst: 1 },
      });
      expect((await call(untrusted, '1.1.1.1')).status).toBe(404);
      // a spoofed address does not give a fresh bucket
      expect((await call(untrusted, '2.2.2.2')).status).toBe(429);
      server?.close();

      const trusted = await start(missing, {
        rateLimit: {
          perMinute: 1,
          burst: 1,
          trustProxyHeader: 'x-forwarded-for',
        },
      });
      expect((await call(trusted, '1.1.1.1')).status).toBe(404);
      expect((await call(trusted, '1.1.1.1')).status).toBe(429);
      expect((await call(trusted, '2.2.2.2')).status).toBe(404);
    });

    it('answers 503 with Retry-After when the server is busy', async () => {
      const base = await start(async () => {
        throw createBusyError(7);
      });
      const busy = await fetch(`${base}/img/${token()}`);
      expect(busy.status).toBe(503);
      expect(busy.headers.get('retry-after')).toBe('7');
    });
  });
});
