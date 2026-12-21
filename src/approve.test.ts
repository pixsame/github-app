import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  approve,
  gitBlobSha,
  renderCommitMessage,
  selectByName,
} from './approve.js';
import { mergeManifests } from './manifest.js';
import {
  API,
  entry,
  HEAD_SHA,
  manifest,
  must,
  OTHER_SHA,
  png,
} from './test-utils.js';

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const BASELINE = 'cypress/e2e/__image_snapshots__/home_#0.png';
const BASELINE_DIR = 'cypress/e2e/__image_snapshots__';
const run = () =>
  mergeManifests([
    {
      artifactId: 9,
      artifactName: 'test',
      zipPath: 'm.json',
      manifest: manifest([entry(), entry({ name: 'ok_#0', status: 'passed' })]),
    },
  ]);
const request = {
  owner: 'o',
  repo: 'r',
  branch: 'feat/x',
  expectedHeadSha: HEAD_SHA,
  selection: 'all' as const,
  actor: { login: 'alice', id: 1 },
  commitMessage: 'test: approve {count} ({names}) by {user}',
  runUrl: 'https://run',
};
const ref = () => nock(API).get('/repos/o/r/git/ref/heads%2Ffeat%2Fx');

describe('gitBlobSha', () => {
  it('matches git hash-object', () => {
    expect(gitBlobSha(Buffer.from('hello\n'))).toBe(
      'ce013625030ba8dba906f756967f9e9ca394464a',
    );
  });
});

describe('renderCommitMessage', () => {
  it('fills the placeholders', () => {
    expect(
      renderCommitMessage('test: approve {count} ({names}) by {user} {run}', {
        count: 2,
        names: ['a', 'b'],
        user: 'alice',
        run: 'url',
      }),
    ).toBe('test: approve 2 (a, b) by alice url');
  });
});

describe('approve', () => {
  it('commits the selected .actual.png files over their baselines in one commit', async () => {
    const actual = png('actual');
    let tree: unknown;
    let commit: Record<string, unknown> | undefined;
    ref().reply(200, { object: { sha: HEAD_SHA } });
    nock(API)
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
      .query({ ref: HEAD_SHA })
      .reply(200, { type: 'file', sha: 'old-blob' })
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE_DIR)}`)
      .query({ ref: HEAD_SHA })
      .reply(200, [{ type: 'file', path: BASELINE }])
      .post('/repos/o/r/git/blobs', {
        content: actual.toString('base64'),
        encoding: 'base64',
      })
      .reply(201, { sha: 'new-blob' })
      .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
      .reply(200, { tree: { sha: 'tree-0' } })
      .post('/repos/o/r/git/trees', (body) => {
        tree = body;
        return true;
      })
      .reply(201, { sha: 'tree-1' })
      .post('/repos/o/r/git/commits', (body) => {
        commit = body;
        return true;
      })
      .reply(201, { sha: 'commit-1' })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx', {
        sha: 'commit-1',
        force: false,
      })
      .reply(200, {});

    const result = await approve(octokit, request, {
      run: run(),
      readActual: async () => actual,
    });

    expect(result).toMatchObject({
      commitSha: 'commit-1',
      unknown: [],
      skipped: [],
    });
    expect(result.approved.map((e) => e.entry.name)).toEqual(['home_#0']);
    expect(tree).toEqual({
      base_tree: 'tree-0',
      tree: [{ path: BASELINE, mode: '100644', type: 'blob', sha: 'new-blob' }],
    });
    expect(commit).toMatchObject({
      message: 'test: approve 1 (home_#0) by alice',
      parents: [HEAD_SHA],
      author: { name: 'alice', email: '1+alice@users.noreply.github.com' },
    });
  });

  it('skips files that already hold the same bytes and entries without an actual image', async () => {
    const actual = png('actual');
    ref().reply(200, { object: { sha: HEAD_SHA } });
    nock(API)
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
      .query({ ref: HEAD_SHA })
      .reply(200, { type: 'file', sha: gitBlobSha(actual) })
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE_DIR)}`)
      .query({ ref: HEAD_SHA })
      .reply(200, [{ type: 'file', path: BASELINE }]);

    const result = await approve(octokit, request, {
      run: run(),
      readActual: async () => actual,
    });
    expect(result.commitSha).toBeNull();
    expect(result.skipped.map((s) => s.reason)).toEqual(['already approved']);

    ref().reply(200, { object: { sha: HEAD_SHA } });
    const missing = await approve(octokit, request, {
      run: run(),
      readActual: async () => null,
    });
    expect(missing.skipped[0]?.reason).toMatch(/not in the artifact/);
  });

  it('treats a missing baseline as a new file', async () => {
    const actual = png('actual');
    ref().reply(200, { object: { sha: HEAD_SHA } });
    nock(API)
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
      .query({ ref: HEAD_SHA })
      .reply(404, { message: 'Not Found' })
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE_DIR)}`)
      .query(true)
      .reply(200, [])
      .post('/repos/o/r/git/blobs')
      .reply(201, { sha: 'new-blob' })
      .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
      .reply(200, { tree: { sha: 'tree-0' } })
      .post('/repos/o/r/git/trees')
      .reply(201, { sha: 'tree-1' })
      .post('/repos/o/r/git/commits')
      .reply(201, { sha: 'commit-1' })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
      .reply(200, {});
    const result = await approve(octokit, request, {
      run: run(),
      readActual: async () => actual,
    });
    expect(result.commitSha).toBe('commit-1');
  });

  it('does nothing when the branch moved on', async () => {
    ref().reply(200, { object: { sha: OTHER_SHA } });
    const result = await approve(octokit, request, {
      run: run(),
      readActual: async () => png('x'),
    });
    expect(result).toMatchObject({
      commitSha: null,
      staleHead: OTHER_SHA,
      approved: [],
    });
  });

  it('retries once on a non-fast-forward update and gives up if the head changed', async () => {
    const actual = png('actual');
    ref().reply(200, { object: { sha: HEAD_SHA } });
    nock(API)
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
      .query({ ref: HEAD_SHA })
      .reply(404, {})
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE_DIR)}`)
      .query(true)
      .reply(200, [])
      .post('/repos/o/r/git/blobs')
      .reply(201, { sha: 'new-blob' })
      .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
      .times(2)
      .reply(200, { tree: { sha: 'tree-0' } })
      .post('/repos/o/r/git/trees')
      .times(2)
      .reply(201, { sha: 'tree-1' })
      .post('/repos/o/r/git/commits')
      .times(2)
      .reply(201, { sha: 'commit-1' })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
      .reply(422, { message: 'Update is not a fast forward' })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
      .reply(200, {});
    ref().reply(200, { object: { sha: HEAD_SHA } });

    const retried = await approve(octokit, request, {
      run: run(),
      readActual: async () => actual,
    });
    expect(retried.commitSha).toBe('commit-1');

    ref().reply(200, { object: { sha: HEAD_SHA } });
    nock(API)
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
      .query({ ref: HEAD_SHA })
      .reply(404, {})
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE_DIR)}`)
      .query(true)
      .reply(200, [])
      .post('/repos/o/r/git/blobs')
      .reply(201, { sha: 'new-blob' })
      .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
      .reply(200, { tree: { sha: 'tree-0' } })
      .post('/repos/o/r/git/trees')
      .reply(201, { sha: 'tree-1' })
      .post('/repos/o/r/git/commits')
      .reply(201, { sha: 'commit-1' })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
      .reply(422, { message: 'Update is not a fast forward' });
    ref().reply(200, { object: { sha: OTHER_SHA } });

    const moved = await approve(octokit, request, {
      run: run(),
      readActual: async () => actual,
    });
    expect(moved).toMatchObject({ commitSha: null, staleHead: OTHER_SHA });
  });

  it('refuses approve-all for colliding platforms and reports unknown names', async () => {
    const collide = mergeManifests([
      {
        artifactId: 9,
        artifactName: 'test',
        zipPath: 'm.json',
        manifest: manifest([
          entry(),
          entry({
            platform: {
              os: 'darwin',
              browser: { name: 'chrome', version: '1' },
            },
          }),
        ]),
      },
    ]);
    ref().reply(200, { object: { sha: HEAD_SHA } });
    const all = await approve(octokit, request, {
      run: collide,
      readActual: async () => png('x'),
    });
    expect(all.commitSha).toBeNull();
    expect(all.skipped.every((s) => /one by one/.test(s.reason))).toBe(true);

    ref().reply(200, { object: { sha: HEAD_SHA } });
    const named = await approve(
      octokit,
      { ...request, selection: { names: ['ghost_#0', 'ok_#0'] } },
      { run: run(), readActual: async () => png('x') },
    );
    expect(named.unknown).toEqual(['ghost_#0']);
    expect(named.skipped[0]?.reason).toBe('status is `passed`');
  });

  describe('hardening', () => {
    const runOf = (
      overrides: Parameters<typeof entry>[0] = {},
      manifestOverrides: Parameters<typeof manifest>[1] = {},
    ) =>
      mergeManifests([
        {
          artifactId: 9,
          artifactName: 'test',
          zipPath: 'm.json',
          manifest: manifest([entry(overrides)], manifestOverrides),
        },
      ]);
    const atPath = (baseline: string) => ({
      images: {
        baseline: { path: baseline },
        actual: { path: 'a.actual.png' },
        diff: { path: null },
      },
    });

    it.each([
      '../escape.png',
      'cypress/../../escape.png',
      '/abs/escape.png',
      'a\\..\\escape.png',
      '.github/workflows/ci.png',
      '.git/hooks/x.png',
      'src/.hidden/x.png',
      'node_modules/x/y.png',
      'cypress/e2e/home.svg',
      'cypress/e2e/home.png.sh',
      'cypress/e2e/home',
    ])(
      'never writes to %s and makes no GitHub write call',
      async (baseline) => {
        // no blob/tree/commit/contents mock: any call would fail the test
        ref().reply(200, { object: { sha: HEAD_SHA } });
        const result = await approve(octokit, request, {
          run: runOf(atPath(baseline)),
          readActual: async () => png('x'),
        });
        expect(result.commitSha).toBeNull();
        expect(result.approved).toEqual([]);
        expect(result.skipped).toHaveLength(1);
        expect(nock.pendingMocks()).toEqual([]);
      },
    );

    it('refuses an actual image that is not a PNG', async () => {
      ref().reply(200, { object: { sha: HEAD_SHA } });
      const result = await approve(octokit, request, {
        run: run(),
        readActual: async () => Buffer.from('<script>alert(1)</script>'),
      });
      expect(result.commitSha).toBeNull();
      expect(result.skipped[0]?.reason).toMatch(/not a PNG/);
    });

    it('refuses an image whose hash differs from the manifest', async () => {
      ref().reply(200, { object: { sha: HEAD_SHA } });
      const result = await approve(octokit, request, {
        run: runOf({ hashes: { actual: 'e'.repeat(64) } }),
        readActual: async () => png('x'),
      });
      expect(result.commitSha).toBeNull();
      expect(result.skipped[0]?.reason).toMatch(/hash/);
    });

    it('refuses manifests of another repository, run or commit', async () => {
      for (const ci of [
        { repository: 'evil/r' },
        { runId: '1' },
        { pullRequest: { number: 7, headSha: OTHER_SHA } },
      ]) {
        ref().reply(200, { object: { sha: HEAD_SHA } });
        const base = manifest().ci;
        const result = await approve(
          octokit,
          { ...request, runId: 555 },
          {
            run: runOf({}, { ci: { ...must(base), ...ci } }),
            readActual: async () => png('x'),
          },
        );
        expect(result.commitSha).toBeNull();
        expect(result.skipped).toHaveLength(1);
      }
    });

    it.each(['symlink', 'submodule'])(
      'does not replace a %s at the baseline path',
      async (type) => {
        ref().reply(200, { object: { sha: HEAD_SHA } });
        nock(API)
          .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
          .query({ ref: HEAD_SHA })
          .reply(200, { type, sha: 'x' });
        const result = await approve(octokit, request, {
          run: run(),
          readActual: async () => png('x'),
        });
        expect(result.commitSha).toBeNull();
        expect(result.skipped[0]?.reason).toContain(type);
      },
    );

    it('keeps manifest-controlled names out of the commit message structure', async () => {
      let message = '';
      ref().reply(200, { object: { sha: HEAD_SHA } });
      nock(API)
        .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
        .query({ ref: HEAD_SHA })
        .reply(200, { type: 'file', sha: 'old' })
        .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE_DIR)}`)
        .query({ ref: HEAD_SHA })
        .reply(200, [{ type: 'file', path: BASELINE }])
        .post('/repos/o/r/git/blobs')
        .reply(201, { sha: 'b' })
        .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
        .reply(200, { tree: { sha: 't0' } })
        .post('/repos/o/r/git/trees')
        .reply(201, { sha: 't1' })
        .post('/repos/o/r/git/commits', (body) => {
          message = body.message;
          return true;
        })
        .reply(201, { sha: 'c1' })
        .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
        .reply(200, {});
      await approve(octokit, request, {
        run: runOf({ name: 'x\n\nCo-authored-by: Victim <v@example.com>' }),
        readActual: async () => png('x'),
      });
      expect(message).not.toContain('\n');
      expect(message).toBe(
        'test: approve 1 (x Co-authored-by: Victim <v@example.com>) by alice',
      );
    });

    it('writes a baseline path only once per commit and respects the file limit', async () => {
      const two = mergeManifests([
        {
          artifactId: 9,
          artifactName: 'test',
          zipPath: 'm.json',
          manifest: manifest([
            entry(),
            entry({ name: 'other_#0', variant: 'v2' }),
          ]),
        },
      ]);
      ref().reply(200, { object: { sha: HEAD_SHA } });
      nock(API)
        .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
        .query({ ref: HEAD_SHA })
        .reply(200, { type: 'file', sha: 'old' })
        .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE_DIR)}`)
        .query({ ref: HEAD_SHA })
        .reply(200, [{ type: 'file', path: BASELINE }])
        .post('/repos/o/r/git/blobs')
        .reply(201, { sha: 'b' })
        .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
        .reply(200, { tree: { sha: 't0' } })
        .post('/repos/o/r/git/trees', (body) => body.tree.length === 1)
        .reply(201, { sha: 't1' })
        .post('/repos/o/r/git/commits')
        .reply(201, { sha: 'c1' })
        .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
        .reply(200, {});
      const result = await approve(
        octokit,
        {
          ...request,
          selection: { names: ['home_#0', 'other_#0'] },
        },
        { run: two, readActual: async () => png('x') },
      );
      expect(result.approved).toHaveLength(1);
      expect(result.skipped[0]?.reason).toMatch(/same baseline/);
    });
  });
});

describe('approve selection and path safety', () => {
  const at = (name: string, baseline: string, overrides = {}) =>
    entry({
      name,
      images: {
        baseline: { path: baseline },
        actual: { path: `${baseline}.actual.png` },
        diff: { path: null },
      },
      ...overrides,
    });
  const runOfEntries = (entries: ReturnType<typeof entry>[]) =>
    mergeManifests([
      {
        artifactId: 9,
        artifactName: 'test',
        zipPath: 'm.json',
        manifest: manifest(entries),
      },
    ]);
  const mockCommit = (onTree?: (tree: { path: string }[]) => void) => {
    nock(API)
      .get(/\/contents\//)
      .query(true)
      .times(20)
      .reply(404, {})
      .post('/repos/o/r/git/blobs')
      .times(5)
      .reply(201, { sha: 'b' })
      .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
      .reply(200, { tree: { sha: 't0' } })
      .post('/repos/o/r/git/trees', (body) => {
        onTree?.(body.tree);
        return true;
      })
      .reply(201, { sha: 't1' })
      .post('/repos/o/r/git/commits')
      .reply(201, { sha: 'c1' })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
      .reply(200, {});
  };

  describe('selectByName', () => {
    const two = () =>
      runOfEntries([
        at('shot', 'a/shot.png', {
          platform: { os: 'linux', arch: 'x64', browser: { name: 'chrome' } },
        }),
        at('shot', 'b/shot.png', {
          platform: {
            os: 'darwin',
            arch: 'arm64',
            browser: { name: 'chrome' },
          },
        }),
        at('solo', 'c/solo.png'),
      ]);

    it('matches the full display name exactly', () => {
      const run = two();
      const picked = selectByName(run, ['shot (linux / chrome)', 'solo']);
      expect(picked.entries.map((e) => e.repoPaths.baseline)).toEqual([
        'a/shot.png',
        'c/solo.png',
      ]);
      expect(picked.unknown).toEqual([]);
      expect(picked.ambiguous).toEqual([]);
    });

    it('refuses a bare name shared by several platforms and reports unknown names', () => {
      const picked = selectByName(two(), ['shot', 'nope', 'solo (linux)']);
      expect(picked.entries).toEqual([]);
      expect(picked.ambiguous).toEqual(['shot']);
      expect(picked.unknown).toEqual(['nope', 'solo (linux)']);
    });

    it('refuses a name that is the display name of one entry and the plain name of another', () => {
      const run = runOfEntries([
        at('foo', 'a/foo.png', {
          platform: { os: 'linux', arch: 'x64', browser: { name: 'chrome' } },
        }),
        at('foo', 'b/foo.png', {
          platform: { os: 'darwin', arch: 'x64', browser: { name: 'chrome' } },
        }),
        at('foo (linux / chrome)', 'c/fake.png'),
      ]);
      const picked = selectByName(run, ['foo (linux / chrome)']);
      expect(picked.entries).toEqual([]);
      expect(picked.ambiguous).toEqual(['foo (linux / chrome)']);
    });
  });

  it('reports ambiguous names without approving anything', async () => {
    ref().reply(200, { object: { sha: HEAD_SHA } });
    const run = runOfEntries([
      at('shot', 'a/shot.png', {
        platform: { os: 'linux', arch: 'x64', browser: { name: 'chrome' } },
      }),
      at('shot', 'b/shot.png', {
        platform: { os: 'darwin', arch: 'x64', browser: { name: 'chrome' } },
      }),
    ]);
    const result = await approve(
      octokit,
      { ...request, selection: { names: ['shot'] } },
      { run, readActual: async () => png('x') },
    );
    expect(result.commitSha).toBeNull();
    expect(result.ambiguous).toEqual(['shot']);
    expect(result.approved).toEqual([]);
  });

  it('skips entries whose key hash collides with another entry of the run', async () => {
    ref().reply(200, { object: { sha: HEAD_SHA } });
    const run = runOfEntries([at('a', 'x/a.png'), at('b', 'x/b.png')]);
    const [first, second] = run.entries;
    must(second).keyHash = must(first).keyHash;
    for (const selection of [
      'all' as const,
      { keyHashes: [must(first).keyHash] },
    ]) {
      ref().reply(200, { object: { sha: HEAD_SHA } });
      const result = await approve(
        octokit,
        { ...request, selection },
        { run, readActual: async () => png('x') },
      );
      expect(result.commitSha).toBeNull();
      expect(result.approved).toEqual([]);
      expect(result.skipped.map((s) => s.reason)).toEqual(
        Array(2).fill(expect.stringMatching(/key hash is shared/)),
      );
    }
  });

  it('treats Unicode-normalisation and case variants of a path as one file', async () => {
    ref().reply(200, { object: { sha: HEAD_SHA } });
    mockCommit();
    const run = runOfEntries([
      at('a', 'shots/café.png'),
      at('b', 'shots/Café.PNG', { variant: 'v2' }),
    ]);
    const result = await approve(octokit, request, {
      run,
      readActual: async () => png('x'),
    });
    expect(result.approved).toHaveLength(1);
    expect(result.skipped[0]?.reason).toMatch(/same baseline/);
  });

  it('rejects a path below another selected path up front', async () => {
    ref().reply(200, { object: { sha: HEAD_SHA } });
    let paths: string[] = [];
    mockCommit((tree) => {
      paths = tree.map((t) => t.path);
    });
    const run = runOfEntries([
      at('file', 'x/a.png'),
      at('dir', 'X/A.png/b.png', { variant: 'v2' }),
    ]);
    const result = await approve(octokit, request, {
      run,
      readActual: async () => png('x'),
    });
    expect(paths).toEqual(['x/a.png']);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toMatch(
      /file cannot also be a directory/,
    );
  });

  it('refuses baselines outside the configured snapshotDirs and makes no write call', async () => {
    ref().reply(200, { object: { sha: HEAD_SHA } });
    const result = await approve(
      octokit,
      { ...request, snapshotDirs: ['somewhere/else'] },
      { run: run(), readActual: async () => png('x') },
    );
    expect(result.commitSha).toBeNull();
    expect(result.skipped[0]?.reason).toMatch(/snapshotDirs/);
  });

  it('refuses a symlink to a regular file at the baseline path', async () => {
    ref().reply(200, { object: { sha: HEAD_SHA } });
    nock(API)
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE)}`)
      .query({ ref: HEAD_SHA })
      .reply(200, { type: 'file', sha: 'target' })
      .get(`/repos/o/r/contents/${encodeURIComponent(BASELINE_DIR)}`)
      .query({ ref: HEAD_SHA })
      .reply(200, [{ type: 'symlink', path: BASELINE }]);
    const result = await approve(octokit, request, {
      run: run(),
      readActual: async () => png('x'),
    });
    expect(result.commitSha).toBeNull();
    expect(result.skipped[0]?.reason).toMatch(/symlink/);
  });

  it('refuses an image with a PNG signature but no valid structure', async () => {
    ref().reply(200, { object: { sha: HEAD_SHA } });
    const result = await approve(octokit, request, {
      run: run(),
      readActual: async () =>
        Buffer.concat([
          Buffer.from('89504e470d0a1a0a', 'hex'),
          Buffer.alloc(100),
        ]),
    });
    expect(result.commitSha).toBeNull();
    expect(result.skipped[0]?.reason).toMatch(/header/);
  });
});

describe('renderCommitMessage trailers', () => {
  it('never lets a name at the start of a line read as a trailer', () => {
    const message = renderCommitMessage(
      'approve\n\n{names}\nCo-authored-by: {user} <u@x>',
      {
        count: 1,
        names: ['Co-authored-by: Victim <v@example.com>'],
        user: 'alice',
        run: 'r',
      },
    );
    const lines = message.split('\n');
    expect(lines[2]).toBe('Co-authored-by - Victim <v@example.com>');
    expect(lines.filter((l) => /^Co-authored-by\s*:/i.test(l))).toHaveLength(1);
    expect(
      renderCommitMessage('{names}', {
        count: 1,
        names: ['Signed-off-by :x\nSigned-off-by: y'],
        user: 'a',
        run: 'r',
      }),
    ).toBe('Signed-off-by - x Signed-off-by: y');
  });
});
