import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import nock from 'nock';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createSetupHandler,
  escapeHtml,
  safeEqual,
  type SetupFetch,
  type SetupHandlerDeps,
} from './setup.js';

beforeAll(() => nock.enableNetConnect(/127\.0\.0\.1/));

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

type Call = { url: string; method: string; body?: string; auth?: string };

/** A GitHub stand-in: one handler per `METHOD url-prefix`. */
const fakeGitHub = (
  routes: Record<string, { status?: number; body: unknown } | 'hang'>,
) => {
  const calls: Call[] = [];
  const fetchImpl: SetupFetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    calls.push({
      url,
      method,
      body: init?.body,
      auth: init?.headers?.authorization,
    });
    const key = Object.keys(routes).find((k) =>
      `${method} ${url}`.startsWith(k),
    );
    const route = key ? routes[key] : undefined;
    if (route === 'hang') throw new DOMException('timed out', 'TimeoutError');
    const status = route?.status ?? (route ? 200 : 404);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => route?.body ?? {},
    };
  };
  return { calls, fetchImpl };
};

const happy = {
  'GET https://api.github.com/user/installations/777/repositories': {
    body: {
      total_count: 12,
      repositories: [
        { full_name: 'acme/web', default_branch: 'main' },
        { full_name: 'acme/odd name', default_branch: 'main' },
        { full_name: 'acme/api', default_branch: 'release/1.x' },
      ],
    },
  },
  'POST https://github.com/login/oauth/access_token': {
    body: { access_token: 'ghu_SECRETTOKEN' },
  },
  'GET https://api.github.com/user/installations': {
    body: {
      installations: [
        { id: 777, account: { login: 'acme', type: 'Organization' } },
      ],
    },
  },
  'GET https://api.github.com/user/marketplace_purchases': {
    body: [{ account: { login: 'acme' }, plan: { name: 'Free' } }],
  },
  'GET https://api.github.com/user': {
    body: { login: 'octocat', type: 'User' },
  },
  'DELETE https://api.github.com/applications/cid/token': {
    status: 204,
    body: {},
  },
};

const start = async (deps: Partial<SetupHandlerDeps> = {}) => {
  const handler = createSetupHandler({
    clientId: 'cid',
    clientSecret: 'csecret',
    publicUrl: 'https://app.example.test',
    docsUrl: 'https://docs.example.test/g',
    ...deps,
  });
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) res.writeHead(404).end('nope');
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    fetch(`${base}${path}`, { redirect: 'manual', headers, method });
};

/** Runs the redirect step and returns the state and the cookie header to send back. */
const begin = async (
  get: Awaited<ReturnType<typeof start>>,
  path = '/setup?installation_id=777',
) => {
  const res = await get(path);
  const location = new URL(res.headers.get('location') ?? '');
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return {
    res,
    location,
    state: location.searchParams.get('state') ?? '',
    cookie,
  };
};

describe('GET /setup', () => {
  it('does not exist without the client id and secret', async () => {
    const get = await start({ clientId: undefined });
    expect((await get('/setup')).status).toBe(404);
    const get2 = await start({ clientSecret: undefined });
    expect((await get2('/setup?code=x&state=y')).status).toBe(404);
  });

  it('redirects to GitHub with a random state kept in a hardened cookie', async () => {
    const get = await start();
    const { res, location } = await begin(get);
    expect(res.status).toBe(302);
    expect(location.origin + location.pathname).toBe(
      'https://github.com/login/oauth/authorize',
    );
    expect(location.searchParams.get('client_id')).toBe('cid');
    expect(location.searchParams.get('redirect_uri')).toBe(
      'https://app.example.test/setup',
    );
    const state = location.searchParams.get('state') ?? '';
    expect(state).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`pixsame_setup=${state}.777`);
    for (const attr of [
      'HttpOnly',
      'SameSite=Lax',
      'Secure',
      'Max-Age=600',
      'Path=/setup',
    ]) {
      expect(setCookie).toContain(attr);
    }
    expect((await begin(get)).state).not.toBe(state);
  });

  it('starts again when there is a code but no state (install-time authorization)', async () => {
    const get = await start();
    const res = await get('/setup?code=abc&installation_id=777');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('/login/oauth/authorize');
    expect(res.headers.get('set-cookie')).toContain('.777');
  });

  it('rejects a state that differs from the cookie, and a missing cookie', async () => {
    const gh = fakeGitHub(happy);
    const get = await start({ fetchImpl: gh.fetchImpl });
    const { cookie } = await begin(get);
    const bad = await get('/setup?code=abc&state=AAAAAAAAAAAAAAAAAAAAAAAA', {
      cookie,
    });
    expect(bad.status).toBe(403);
    expect(await bad.text()).toContain('state did not match');
    const none = await get('/setup?code=abc&state=AAAAAAAAAAAAAAAAAAAAAAAA');
    expect(none.status).toBe(403);
    expect(gh.calls).toEqual([]);
  });

  it('rejects an installation id that is not digits', async () => {
    const get = await start();
    expect((await get('/setup?installation_id=1abc')).status).toBe(400);
    expect((await get('/setup?installation_id=%3Cscript%3E')).status).toBe(400);
  });

  it('rejects a spoofed installation id with 403 and still revokes the token', async () => {
    const gh = fakeGitHub(happy);
    const get = await start({ fetchImpl: gh.fetchImpl });
    const { state, cookie } = await begin(get, '/setup?installation_id=999');
    const res = await get(
      `/setup?code=abc&state=${state}&installation_id=999`,
      { cookie },
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('not one of your installations');
    expect(gh.calls.some((c) => c.method === 'DELETE')).toBe(true);
    expect(gh.calls.some((c) => c.url.includes('marketplace_purchases'))).toBe(
      false,
    );
  });

  it('confirms the installation, shows the account, revokes the token and sets the headers', async () => {
    const gh = fakeGitHub(happy);
    const log = vi.fn();
    const get = await start({ fetchImpl: gh.fetchImpl, log });
    const { state, cookie } = await begin(get);
    const res = await get(
      `/setup?code=abc&state=${state}&installation_id=777`,
      { cookie },
    );
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('octocat');
    expect(html).toContain('acme');
    expect(html).toContain('Free');
    expect(html).toContain('upload-artifact');
    expect(html).toContain('.github/pixsame.yml');
    expect(html).toContain('optional');
    expect(html).toContain(
      'href="https://github.com/acme/web/new/main?filename=.github/workflows/visual-regression.yml&amp;value=name%3A%20visual%0A',
    );
    expect(html).toContain('/acme/api/new/release/1.x?filename=');
    expect(html).toContain('>Vitest</a>');
    expect(html).not.toContain('odd name');
    expect(html).toContain('Showing 2 of 12 repositories.');
    expect(html).toContain('href="https://docs.example.test/g"');
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');

    const exchange = gh.calls[0];
    expect(JSON.parse(exchange?.body ?? '{}')).toEqual({
      client_id: 'cid',
      client_secret: 'csecret',
      code: 'abc',
      redirect_uri: 'https://app.example.test/setup',
    });
    const revoke = gh.calls.at(-1);
    expect(revoke?.method).toBe('DELETE');
    expect(revoke?.url).toBe('https://api.github.com/applications/cid/token');
    expect(JSON.parse(revoke?.body ?? '{}')).toEqual({
      access_token: 'ghu_SECRETTOKEN',
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /SECRETTOKEN|csecret|abc/,
    );
  });

  it('works with an empty marketplace purchase list or a refused call', async () => {
    for (const purchases of [
      { body: [] },
      { status: 403, body: { message: 'no' } },
    ]) {
      const gh = fakeGitHub({
        ...happy,
        'GET https://api.github.com/user/marketplace_purchases': purchases,
      });
      const get = await start({ fetchImpl: gh.fetchImpl });
      const { state, cookie } = await begin(get);
      const res = await get(
        `/setup?code=abc&state=${state}&installation_id=777`,
        { cookie },
      );
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain('Marketplace plan');
    }
  });

  it('answers 400 when GitHub refuses the code, and 502 on a timeout', async () => {
    let gh = fakeGitHub({
      ...happy,
      'POST https://github.com/login/oauth/access_token': {
        body: { error: 'bad_verification_code' },
      },
    });
    let get = await start({ fetchImpl: gh.fetchImpl });
    let begun = await begin(get);
    expect(
      (
        await get(`/setup?code=abc&state=${begun.state}`, {
          cookie: begun.cookie,
        })
      ).status,
    ).toBe(400);

    gh = fakeGitHub({
      ...happy,
      'GET https://api.github.com/user/installations': 'hang',
    });
    get = await start({ fetchImpl: gh.fetchImpl });
    begun = await begin(get);
    const res = await get(
      `/setup?code=abc&state=${begun.state}&installation_id=777`,
      { cookie: begun.cookie },
    );
    expect(res.status).toBe(502);
    expect(gh.calls.some((c) => c.method === 'DELETE')).toBe(true);
  });

  it('escapes everything that comes from GitHub', async () => {
    const evil = '<img src=x onerror=alert(1)>"\'&';
    const gh = fakeGitHub({
      ...happy,
      'GET https://api.github.com/user/installations': {
        body: {
          installations: [{ id: 777, account: { login: evil, type: evil } }],
        },
      },
      'GET https://api.github.com/user/marketplace_purchases': {
        body: [{ account: { login: evil }, plan: { name: evil } }],
      },
      'GET https://api.github.com/user': { body: { login: evil } },
    });
    const get = await start({ fetchImpl: gh.fetchImpl });
    const { state, cookie } = await begin(get);
    const html = await (
      await get(`/setup?code=abc&state=${state}&installation_id=777`, {
        cookie,
      })
    ).text();
    expect(html).not.toContain('<img');
    expect(html).toContain(
      '&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;',
    );
    expect(escapeHtml('<a href="x">')).toBe('&lt;a href=&quot;x&quot;&gt;');
  });

  it('is rate limited and accepts only GET and HEAD', async () => {
    const get = await start({ rateLimit: { perMinute: 1, burst: 2 } });
    expect((await get('/setup')).status).toBe(302);
    expect((await get('/setup')).status).toBe(302);
    const limited = await get('/setup');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    const post = await (await start())('/setup', {}, 'POST');
    expect(post.status).toBe(405);
  });

  it('leaves other URLs alone', async () => {
    const get = await start();
    expect((await get('/healthz')).status).toBe(404);
  });
});

describe('safeEqual', () => {
  it('compares equal and different strings of any length', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
