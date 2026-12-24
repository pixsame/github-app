import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { clientKeyFor, createRateLimiter } from './images.js';

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 10_000;
const COOKIE_NAME = 'pixsame_setup';
const COOKIE_MAX_AGE_SECONDS = 600;
const MAX_INSTALLATION_PAGES = 10;

const SETUP_ROUTE = /^\/setup\/?$/;
const DIGITS = /^\d{1,19}$/;
const STATE = /^[A-Za-z0-9_-]{16,128}$/;

export type SetupFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export type SetupLog = (
  level: 'info' | 'warn',
  fields: Record<string, unknown>,
  message: string,
) => void;

export type SetupHandlerDeps = {
  /** `/setup` answers only when both the id and the secret are set; otherwise the route does not exist. */
  clientId?: string;
  clientSecret?: string;
  publicUrl: string;
  docsUrl: string;
  /** `perMinute` 0 (or no option) disables the limit. */
  rateLimit?: { perMinute: number; burst: number; trustProxyHeader?: string };
  fetchImpl?: SetupFetch;
  now?: () => number;
  log?: SetupLog;
};

export const escapeHtml = (value: unknown): string =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** Constant-time string comparison (both sides are hashed first, so lengths do not leak). */
export const safeEqual = (a: string, b: string): boolean =>
  timingSafeEqual(sha256(a), sha256(b));

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#1f2328}code,pre{background:#f6f8fa;border-radius:4px;padding:.1em .3em}pre{padding:.75em;overflow:auto}a{color:#0969da}</style></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;

const securityHeaders = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

type Account = { login: string; type?: string };
type Installation = { id: number; account: Account | null };
type Purchase = { account: Account; plan: string };

type SetupResult =
  | {
      kind: 'ok';
      user: Account;
      installation: Installation | null;
      purchases: Purchase[];
    }
  | { kind: 'error'; status: number; message: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null;

const str = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : undefined;

const toAccount = (v: unknown): Account | null =>
  isRecord(v) && typeof v.login === 'string'
    ? { login: v.login, type: str(v.type) }
    : null;

const cookieValue = (
  req: IncomingMessage,
  name: string,
): string | undefined => {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim();
    }
  }
  return undefined;
};

/**
 * `GET /setup`: the GitHub App's Setup URL (and, when "Request user
 * authorization (OAuth) during installation" is on, its Callback URL). The
 * `installation_id` GitHub puts on the redirect can be forged, so it is never
 * trusted: the visitor authorizes with GitHub, and the installation counts
 * only when it is in that user's own `GET /user/installations`. The user token
 * is used for three calls and revoked; nothing is stored but a short-lived
 * state cookie.
 *
 * Returns `false` for other URLs, and for `/setup` itself when the client
 * credentials are not configured.
 */
export const createSetupHandler = ({
  clientId,
  clientSecret,
  publicUrl,
  docsUrl,
  rateLimit,
  fetchImpl = fetch as unknown as SetupFetch,
  now = Date.now,
  log = () => undefined,
}: SetupHandlerDeps) => {
  const limiter =
    rateLimit && rateLimit.perMinute > 0
      ? createRateLimiter({ ...rateLimit, now })
      : undefined;
  const secure = publicUrl.startsWith('https:');
  const redirectUri = `${publicUrl}/setup`;

  const cookie = (value: string, maxAge: number) =>
    `${COOKIE_NAME}=${value}; Max-Age=${maxAge}; Path=/setup; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

  const send = (
    res: ServerResponse,
    status: number,
    html: string,
    extra: Record<string, string> = {},
  ) => {
    res.writeHead(status, { ...securityHeaders, ...extra }).end(html);
  };

  const fail = (res: ServerResponse, status: number, message: string) =>
    send(
      res,
      status,
      page(
        'Setup did not complete',
        `<p>${escapeHtml(message)}</p><p>Start again from the installation page on GitHub, or open <code>${escapeHtml(redirectUri)}</code>.</p>`,
      ),
      { 'set-cookie': cookie('', 0) },
    );

  const request = async (
    url: string,
    init: Parameters<SetupFetch>[1],
  ): Promise<{ status: number; ok: boolean; body: unknown }> => {
    const response = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null);
    return { status: response.status, ok: response.ok, body };
  };

  const apiGet = (path: string, token: string) =>
    request(`${API}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'pixsame-github-app',
      },
    });

  const revoke = async (token: string): Promise<void> => {
    await request(`${API}/applications/${clientId}/token`, {
      method: 'DELETE',
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'pixsame-github-app',
      },
      body: JSON.stringify({ access_token: token }),
    }).catch(() => {
      // best effort: the token expires on its own after 8 hours
      log('warn', {}, 'setup: could not revoke the user token');
    });
  };

  const complete = async (
    code: string,
    installationId: string | undefined,
  ): Promise<SetupResult> => {
    const exchanged = await request(TOKEN_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'pixsame-github-app',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
    const token = isRecord(exchanged.body)
      ? str(exchanged.body.access_token)
      : undefined;
    if (!exchanged.ok || !token) {
      return {
        kind: 'error',
        status: 400,
        message:
          'GitHub did not accept the authorization code (it may have expired or been used already).',
      };
    }
    try {
      const me = await apiGet('/user', token);
      const user = me.ok ? toAccount(me.body) : null;
      if (!user) {
        return {
          kind: 'error',
          status: 502,
          message: 'Could not read your GitHub account.',
        };
      }

      let installation: Installation | null = null;
      if (installationId) {
        for (let pageNo = 1; pageNo <= MAX_INSTALLATION_PAGES; pageNo += 1) {
          const list = await apiGet(
            `/user/installations?per_page=100&page=${pageNo}`,
            token,
          );
          const items =
            list.ok &&
            isRecord(list.body) &&
            Array.isArray(list.body.installations)
              ? (list.body.installations as unknown[])
              : null;
          if (!items) {
            return {
              kind: 'error',
              status: 502,
              message: 'Could not read your GitHub App installations.',
            };
          }
          const found = items.find(
            (item) => isRecord(item) && String(item.id) === installationId,
          );
          if (isRecord(found)) {
            installation = {
              id: Number(installationId),
              account: toAccount(found.account),
            };
            break;
          }
          if (items.length < 100) break;
        }
        if (!installation) {
          return {
            kind: 'error',
            status: 403,
            message:
              'This installation is not one of your installations, so it was not accepted. The installation_id in the link cannot be trusted.',
          };
        }
      }

      // not every installation comes from Marketplace (and the call may be refused): an empty list is fine
      const bought = await apiGet('/user/marketplace_purchases', token).catch(
        () => null,
      );
      const purchases: Purchase[] =
        bought?.ok && Array.isArray(bought.body)
          ? (bought.body as unknown[]).flatMap((item) => {
              if (!isRecord(item)) return [];
              const account = toAccount(item.account);
              const plan = isRecord(item.plan)
                ? str(item.plan.name)
                : undefined;
              return account && plan ? [{ account, plan }] : [];
            })
          : [];
      return { kind: 'ok', user, installation, purchases };
    } finally {
      await revoke(token);
    }
  };

  const render = (result: Extract<SetupResult, { kind: 'ok' }>) => {
    const { user, installation, purchases } = result;
    const where = installation
      ? `<p>Installed on <strong>${escapeHtml(installation.account?.login ?? 'your account')}</strong>${installation.account?.type ? ` (${escapeHtml(installation.account.type)})` : ''}, signed in as <strong>${escapeHtml(user.login)}</strong>.</p>`
      : `<p>Signed in as <strong>${escapeHtml(user.login)}</strong>.</p>`;
    const plans = purchases.length
      ? `<p>Marketplace plan: ${purchases.map((p) => `<strong>${escapeHtml(p.plan)}</strong> (${escapeHtml(p.account.login)})`).join(', ')}.</p>`
      : '';
    const docs = /^https?:\/\//.test(docsUrl)
      ? `<p><a href="${escapeHtml(docsUrl)}" rel="noopener noreferrer">Read the setup guide</a></p>`
      : '';
    return page(
      'pixsame is installed',
      `${where}${plans}<h2>What to do next</h2><ol><li>Make your workflow upload the visual regression manifest and the screenshots as an artifact (with <code>actions/upload-artifact</code>, also when the tests fail).</li><li>Open a pull request with a changed screenshot. Pixsame comments with the diffs when the run finishes.</li></ol><p>A <code>.github/pixsame.yml</code> file is optional. Add one only to change the defaults.</p>${docs}`,
    );
  };

  return async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const rawUrl = req.url ?? '';
    const pathname = rawUrl.split('?')[0] ?? '';
    if (!SETUP_ROUTE.test(pathname)) return false;
    if (!clientId || !clientSecret) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return true;
    }
    if (limiter) {
      const taken = limiter.take(
        clientKeyFor(req, rateLimit?.trustProxyHeader),
      );
      if (!taken.ok) {
        res
          .writeHead(429, {
            'content-type': 'text/plain',
            'retry-after': String(taken.retryAfterSeconds),
          })
          .end('too many requests');
        return true;
      }
    }

    const query = new URL(rawUrl, 'http://localhost').searchParams;
    const queryInstallation = query.get('installation_id') ?? undefined;
    if (queryInstallation !== undefined && !DIGITS.test(queryInstallation)) {
      fail(res, 400, 'The installation_id must be a number.');
      return true;
    }
    if (query.get('error')) {
      fail(res, 400, 'The authorization was not granted.');
      return true;
    }

    // cookie value: <state>.<installation id or empty>
    const [cookieState, cookieInstallation] = (
      cookieValue(req, COOKIE_NAME) ?? ''
    ).split('.');
    const installationId =
      queryInstallation ??
      (cookieInstallation && DIGITS.test(cookieInstallation)
        ? cookieInstallation
        : undefined);
    const code = query.get('code');
    const state = query.get('state');

    // GitHub's install-time authorization sends `code` without our `state`: authorize again with one of ours
    if (!code || !state) {
      const fresh = randomBytes(24).toString('base64url');
      const location = new URL(AUTHORIZE_URL);
      location.searchParams.set('client_id', clientId);
      location.searchParams.set('redirect_uri', redirectUri);
      location.searchParams.set('state', fresh);
      res.writeHead(302, {
        location: location.toString(),
        'set-cookie': cookie(
          `${fresh}.${installationId ?? ''}`,
          COOKIE_MAX_AGE_SECONDS,
        ),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      return true;
    }

    if (!STATE.test(state) || !cookieState || !safeEqual(state, cookieState)) {
      fail(
        res,
        403,
        'The state did not match, so the request was rejected (the link may be old, or opened in another browser).',
      );
      return true;
    }

    const result = await complete(code, installationId).catch(
      (error: unknown): SetupResult => {
        log(
          'warn',
          { reason: error instanceof Error ? error.name : 'unknown' },
          'setup: request to GitHub failed',
        );
        return {
          kind: 'error',
          status: 502,
          message: 'GitHub did not answer in time. Try again.',
        };
      },
    );
    if (result.kind === 'error') {
      log('warn', { status: result.status }, 'setup: rejected');
      fail(res, result.status, result.message);
      return true;
    }
    log(
      'info',
      {
        userLogin: result.user.login,
        installationId: result.installation?.id,
        accountLogin: result.installation?.account?.login,
        plans: result.purchases.map((p) => p.plan),
      },
      'setup: installation confirmed',
    );
    send(res, 200, render(result), { 'set-cookie': cookie('', 0) });
    return true;
  };
};
