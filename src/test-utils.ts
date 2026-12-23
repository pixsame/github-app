import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import {
  getManifestFileName,
  MANIFEST_SPEC_VERSION,
  summarize,
  type Manifest,
  type ManifestEntry,
} from 'visual-regression-manifest';
import { strToU8, zipSync } from 'fflate';
import nock from 'nock';
import { Probot, ProbotOctokit, type ApplicationFunction } from 'probot';
import type { FetchLike } from './artifacts.js';
import { readEnv, type Env } from './env.js';

export const API = 'https://api.github.com';

export const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

export const HEAD_SHA = 'a'.repeat(40);
export const OTHER_SHA = 'b'.repeat(40);

export const tmpDir = () => mkdtemp(path.join(os.tmpdir(), 'pixsame-app-'));

/** Unwraps an optional value in a test; fails loudly instead of a non-null assertion. */
export const must = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) {
    throw new Error('expected a value');
  }
  return value;
};

export const testEnv = async (
  overrides: Record<string, string> = {},
): Promise<Env> =>
  readEnv({
    APP_ID: '123',
    PRIVATE_KEY: privateKey,
    WEBHOOK_SECRET: 'test',
    IMAGE_URL_SECRET: 'image-secret',
    PUBLIC_URL: 'https://vr.example.test',
    CACHE_DIR: await tmpDir(),
    ...overrides,
  });

export const createTestProbot = async (app: ApplicationFunction) => {
  const probot = new Probot({
    appId: 123,
    privateKey,
    secret: 'test',
    logLevel: 'fatal',
    Octokit: ProbotOctokit.defaults({ retry: { enabled: false } }),
  });
  await probot.load(app, { cwd: process.cwd(), addHandler: () => undefined });
  return probot;
};

const pngChunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
};

/**
 * A structurally valid PNG (signature, IHDR, a text chunk carrying `label`,
 * IEND) without real pixel data; the app only reads headers and sizes.
 */
export const png = (label: string, width = 10, height = 10) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', Buffer.from(`label\0${label}`, 'utf8')),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};

export const zipOf = (files: Record<string, Buffer | string>): Buffer =>
  Buffer.from(
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([name, content]) => [
          name,
          typeof content === 'string'
            ? strToU8(content)
            : new Uint8Array(content),
        ]),
      ),
    ),
  );

/** A fetch stand-in that serves the given zip for every pre-signed URL. */
export const fetchZip =
  (zip: Buffer, { status = 200, contentLength = true } = {}): FetchLike =>
  async () => {
    const response = new Response(new Uint8Array(zip), {
      status,
      headers: contentLength ? { 'content-length': String(zip.length) } : {},
    });
    return response as unknown as Awaited<ReturnType<FetchLike>>;
  };

export const entry = (
  overrides: Partial<ManifestEntry> = {},
): ManifestEntry => ({
  name: 'home_#0',
  test: {
    filePath: '../e2e/home.cy.ts',
    titlePath: ['home', 'renders'],
    retry: 0,
  },
  status: 'failed',
  comparison: { diffRatio: 0.12, maxDiffRatio: 0.01 },
  images: {
    baseline: {
      path: '../e2e/__image_snapshots__/home_#0.png',
      width: 10,
      height: 10,
    },
    actual: {
      path: '../e2e/__image_snapshots__/home_#0.actual.png',
      width: 10,
      height: 10,
    },
    diff: { path: '../e2e/__image_snapshots__/home_#0.diff.png' },
  },
  baselineWritten: false,
  recordedAt: '2026-09-22T10:00:00.000Z',
  message:
    'Image diff factor (12%) is bigger than maximum threshold option 1%.',
  ...overrides,
});

export const manifest = (
  entries: ManifestEntry[] = [entry()],
  overrides: Partial<Manifest> = {},
): Manifest => ({
  reportFormat: 'visual-regression-manifest',
  specVersion: MANIFEST_SPEC_VERSION,
  createdAt: '2026-09-22T10:00:00.000Z',
  updatedAt: '2026-09-22T10:03:00.000Z',
  projectDir: 'cypress/screenshots',
  host: { os: { name: 'linux' }, arch: 'x64' },
  ci: {
    provider: 'github',
    repositoryName: 'o/r',
    commit: 'c'.repeat(40),
    ref: 'refs/pull/7/merge',
    pullRequest: {
      number: 7,
      headSha: HEAD_SHA,
      headRef: 'feat/x',
      baseRef: 'main',
    },
    buildId: '555',
    runAttempt: '1',
  },
  tool: { name: '@pixsame/cypress-plugin-visual-regression-diff' },
  runner: { name: 'cypress', version: '16.1.0' },
  target: {
    kind: 'browser',
    os: { name: 'linux' },
    arch: 'x64',
    browser: { name: 'electron', version: '130' },
    viewport: { width: 1000, height: 660 },
  },
  summary: summarize(entries),
  entries,
  ...overrides,
});

/** Where the Cypress plugin puts the manifest of an e2e run by default. */
export const MANIFEST_ZIP_PATH = `cypress/screenshots/${getManifestFileName('e2e')}`;

/** Artifact zip with one failed screenshot and its three images. */
export const failingArtifactZip = (m: Manifest = manifest()) =>
  zipOf({
    [MANIFEST_ZIP_PATH]: JSON.stringify(m),
    'cypress/e2e/__image_snapshots__/home_#0.png': png('baseline'),
    'cypress/e2e/__image_snapshots__/home_#0.actual.png': png('actual'),
    'cypress/e2e/__image_snapshots__/home_#0.diff.png': png('diff'),
  });

export const repository = {
  id: 1,
  name: 'r',
  full_name: 'o/r',
  html_url: 'https://github.com/o/r',
  owner: { login: 'o', id: 10, type: 'Organization' },
};

export const pull = (overrides: Record<string, unknown> = {}) => ({
  number: 7,
  state: 'open',
  head: { sha: HEAD_SHA, ref: 'feat/x', repo: { full_name: 'o/r' } },
  base: { ref: 'main', repo: { full_name: 'o/r' } },
  ...overrides,
});

export const artifactListing = (overrides: Record<string, unknown> = {}) => ({
  total_count: 1,
  artifacts: [
    {
      id: 9,
      name: 'test',
      size_in_bytes: 1234,
      expired: false,
      expires_at: '2027-01-01T00:00:00Z',
      ...overrides,
    },
  ],
});

/** The GitHub calls every handler makes before doing anything interesting. */
export const github = () => nock(API);

export const mockAuth = (scope: nock.Scope) =>
  scope.post('/app/installations/1/access_tokens').reply(201, {
    token: 'ghs_test',
    permissions: {},
    expires_at: '2100-01-01T00:00:00Z',
  });

export const mockNoConfig = (scope: nock.Scope) =>
  scope
    .get(/\/repos\/o\/r\/contents\/.*pixsame\.yml/)
    .reply(404, { message: 'Not Found' })
    .get(/\/repos\/o\/\.github\/contents\/.*pixsame\.yml/)
    .reply(404, { message: 'Not Found' });

export const mockArtifact = (scope: nock.Scope, listing = artifactListing()) =>
  scope
    .get('/repos/o/r/actions/runs/555/artifacts')
    .query(true)
    .reply(200, listing)
    .get('/repos/o/r/actions/artifacts/9/zip')
    .reply(302, '', { location: 'https://blob.example.test/9.zip' });

export const workflowRunPayload = (
  overrides: Record<string, unknown> = {},
) => ({
  action: 'completed',
  workflow_run: {
    id: 555,
    run_attempt: 1,
    event: 'pull_request',
    conclusion: 'failure',
    head_sha: HEAD_SHA,
    head_branch: 'feat/x',
    head_repository: { owner: { login: 'o' } },
    pull_requests: [{ number: 7 }],
    html_url: 'https://github.com/o/r/actions/runs/555',
    ...overrides,
  },
  repository,
  installation: { id: 1 },
  sender: { login: 'alice', id: 1, type: 'User' },
});

export const checkRunPayload = (
  externalId: string,
  identifier: string,
  overrides: Record<string, unknown> = {},
) => ({
  action: 'requested_action',
  check_run: {
    id: 77,
    external_id: externalId,
    head_sha: HEAD_SHA,
    pull_requests: [{ number: 7 }],
    ...overrides,
  },
  requested_action: { identifier },
  repository,
  installation: { id: 1 },
  sender: { login: 'alice', id: 1, type: 'User' },
});

export const issueCommentPayload = (
  body: string,
  overrides: Record<string, unknown> = {},
) => ({
  action: 'created',
  issue: { number: 7, pull_request: { url: `${API}/repos/o/r/pulls/7` } },
  comment: {
    id: 900,
    body,
    user: { login: 'alice', id: 1, type: 'User' },
  },
  repository,
  installation: { id: 1 },
  sender: { login: 'alice', id: 1, type: 'User' },
  ...overrides,
});

/** The workflow run as the API returns it, bound to the default PR (`o/r`, branch `feat/x`). */
export const workflowRunData = (overrides: Record<string, unknown> = {}) => ({
  id: 555,
  run_attempt: 1,
  status: 'completed',
  head_sha: HEAD_SHA,
  head_branch: 'feat/x',
  event: 'pull_request',
  repository: { full_name: 'o/r' },
  head_repository: { full_name: 'o/r' },
  ...overrides,
});

export const mockWorkflowRun = (
  scope: nock.Scope,
  overrides: Record<string, unknown> = {},
) =>
  scope
    .get('/repos/o/r/actions/runs/555')
    .reply(200, workflowRunData(overrides));

/** A comment written by the app itself, which is the only kind the report is read from. */
export const appComment = (id: number, body: string) => ({
  id,
  body,
  user: { login: 'pixsame[bot]', type: 'Bot' },
  performed_via_github_app: { id: 123 },
});

export type RepoFile = string | { mode: string; sha?: string };

/**
 * Mocks `git.getCommit` and `git.getTree` for one commit of o/r from a flat
 * list of files, the way GitHub's tree API reports them: directories are
 * `040000` trees, regular files `100644`/`100755` blobs, a symlink (to a file
 * or to a directory) a `120000` blob and a submodule a `160000` commit. The
 * value of a path is its mode or `{ mode, sha }`. `requests` lists the tree
 * and commit lookups made, to assert the number of calls.
 */
export const mockRepoTree = (
  files: Record<string, RepoFile>,
  { commit = HEAD_SHA, rootSha = 'tree-0' } = {},
) => {
  type Item = { path: string; mode: string; type: string; sha: string };
  const trees = new Map<string, Item[]>([['', []]]);
  const treeSha = (dir: string) =>
    dir ? `tree-${dir.replaceAll('/', '~')}` : rootSha;
  const typeOf = (mode: string) =>
    mode === '040000' ? 'tree' : mode === '160000' ? 'commit' : 'blob';
  const ensureDir = (dir: string): void => {
    if (trees.has(dir)) return;
    trees.set(dir, []);
    const cut = dir.lastIndexOf('/');
    const parent = cut < 0 ? '' : dir.slice(0, cut);
    ensureDir(parent);
    trees.get(parent)?.push({
      path: dir.slice(cut + 1),
      mode: '040000',
      type: 'tree',
      sha: treeSha(dir),
    });
  };
  for (const [path, spec] of Object.entries(files)) {
    const { mode, sha } = typeof spec === 'string' ? { mode: spec } : spec;
    const cut = path.lastIndexOf('/');
    const dir = cut < 0 ? '' : path.slice(0, cut);
    ensureDir(dir);
    if (mode === '040000') {
      ensureDir(path);
    } else {
      trees.get(dir)?.push({
        path: path.slice(cut + 1),
        mode,
        type: typeOf(mode),
        sha: sha ?? `blob-${path.replaceAll('/', '~')}`,
      });
    }
  }
  const bySha = new Map(
    [...trees].map(([dir, tree]) => [treeSha(dir), tree] as const),
  );
  const requests: string[] = [];
  nock(API)
    .persist()
    .get(`/repos/o/r/git/commits/${commit}`)
    .reply(() => {
      requests.push('commit');
      return [200, { tree: { sha: rootSha } }];
    })
    .get(/^\/repos\/o\/r\/git\/trees\/[^/?]+/)
    .query(true)
    .reply((uri) => {
      const sha = decodeURIComponent(uri.split('?')[0]?.split('/').pop() ?? '');
      requests.push(sha);
      const tree = bySha.get(sha);
      return tree
        ? [200, { sha, tree, truncated: false }]
        : [404, { message: 'Not Found' }];
    });
  return { requests };
};
