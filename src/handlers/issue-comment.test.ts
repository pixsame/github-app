import nock from 'nock';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../index.js';
import { entryKey, keyHash } from '../manifest.js';
import { renderMarker } from '../report.js';
import {
  API,
  appComment,
  createTestProbot,
  entry,
  manifest,
  failingArtifactZip,
  fetchZip,
  HEAD_SHA,
  issueCommentPayload,
  mockArtifact,
  mockAuth,
  mockWorkflowRun,
  mockNoConfig,
  OTHER_SHA,
  pull,
  testEnv,
  mockRepoTree,
} from '../test-utils.js';
import { parseCommand, tokenize } from './issue-comment.js';

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const HASH = keyHash(entryKey(entry(), manifest()));
const BASELINE = 'cypress/e2e/__image_snapshots__/home_#0.png';
const marker = renderMarker({
  runId: 555,
  attempt: 1,
  sha: HEAD_SHA,
  artifacts: [9],
});

const receive = async (
  payload: unknown,
  zip: Buffer = failingArtifactZip(),
) => {
  const probot = await createTestProbot(
    createApp({
      env: await testEnv(),
      fetchImpl: fetchZip(zip),
    }),
  );
  await probot.receive({ id: '1', name: 'issue_comment', payload } as never);
};

describe('parseCommand', () => {
  it('reads the command from the first non-empty line', () => {
    const commands = ['approve-visuals', 'regenerate-visuals'];
    expect(parseCommand('/approve-visuals', commands)).toEqual({ names: [] });
    expect(
      parseCommand('\n  /Regenerate-Visuals `a b` "c d" e\nmore', commands),
    ).toEqual({
      names: ['a b', 'c d', 'e'],
    });
    expect(parseCommand('please /approve-visuals', commands)).toBeNull();
    expect(parseCommand('/deploy', commands)).toBeNull();
    expect(parseCommand('', commands)).toBeNull();
  });

  it('understands the umbrella /pixsame command', () => {
    const commands = ['approve-visuals'];
    expect(parseCommand('/pixsame approve', commands)).toEqual({ names: [] });
    expect(parseCommand('/Pixsame Approve `a b` c', commands)).toEqual({
      names: ['a b', 'c'],
    });
    expect(parseCommand('/pixsame refresh', commands)).toEqual({ names: [] });
    expect(parseCommand('/pixsame', commands)).toBeNull();
    expect(parseCommand('/pixsame deploy', commands)).toBeNull();
    expect(tokenize(`'single quoted' plain`)).toEqual([
      'single quoted',
      'plain',
    ]);
  });
});

describe('issue_comment.created', () => {
  it('approves the named screenshots, reacts and republishes', async () => {
    const reactions: string[] = [];
    let comment = '';
    let tree: Record<string, unknown> | undefined;
    const scope = nock(API);
    mockAuth(scope);
    mockNoConfig(scope);
    scope
      .post('/repos/o/r/issues/comments/900/reactions', (body) => {
        reactions.push(body.content);
        return true;
      })
      .times(2)
      .reply(201, {})
      .get('/repos/o/r/collaborators/alice/permission')
      .reply(200, { permission: 'write' })
      .get('/repos/o/r/pulls/7')
      .reply(200, pull())
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .times(2)
      .reply(200, [appComment(2, `${marker}\nold`)]);
    mockWorkflowRun(scope);
    mockArtifact(scope);
    mockRepoTree({});
    scope
      .get('/repos/o/r/git/ref/heads%2Ffeat%2Fx')
      .reply(200, { object: { sha: HEAD_SHA } })
      .post('/repos/o/r/git/blobs')
      .reply(201, { sha: 'blob-1' })
      .post('/repos/o/r/git/trees', (body) => {
        tree = body;
        return true;
      })
      .reply(201, { sha: 'tree-1' })
      .post('/repos/o/r/git/commits')
      .reply(201, { sha: 'e'.repeat(40) })
      .patch('/repos/o/r/git/refs/heads%2Ffeat%2Fx')
      .reply(200, {})
      .get(`/repos/o/r/commits/${HEAD_SHA}/check-runs`)
      .query(true)
      .times(2)
      .reply(200, {
        total_count: 2,
        check_runs: [
          { id: 70, external_id: '555.1' },
          { id: 77, external_id: `555.1.${HASH}` },
        ],
      })
      .patch('/repos/o/r/check-runs/70')
      .reply(200, {})
      .patch('/repos/o/r/check-runs/77')
      .reply(200, {})
      .patch('/repos/o/r/issues/comments/2', (body) => {
        comment = body.body;
        return true;
      })
      .reply(200, {});

    await receive(issueCommentPayload('/approve-visuals `home_#0`'));

    expect(scope.isDone()).toBe(true);
    expect(reactions).toEqual(['eyes', 'rocket']);
    expect((tree?.tree as { path: string }[])[0]?.path).toBe(BASELINE);
    expect(comment).toContain('approved by @alice in eeeeeee');
  });

  it('refuses users without write access', async () => {
    const reactions: string[] = [];
    let replyBody = '';
    const scope = nock(API);
    mockAuth(scope);
    mockNoConfig(scope);
    scope
      .post('/repos/o/r/issues/comments/900/reactions', (body) => {
        reactions.push(body.content);
        return true;
      })
      .times(2)
      .reply(201, {})
      .get('/repos/o/r/collaborators/alice/permission')
      .reply(200, { permission: 'read' })
      .post('/repos/o/r/issues/7/comments', (body) => {
        replyBody = body.body;
        return true;
      })
      .reply(201, { id: 3 });

    await receive(issueCommentPayload('/approve-visuals'));

    expect(scope.isDone()).toBe(true);
    expect(reactions).toEqual(['eyes', 'confused']);
    expect(replyBody).toContain('@alice you need write access');
  });

  it('does not trust a report marker typed by a person', async () => {
    const replies: string[] = [];
    const scope = nock(API);
    mockAuth(scope);
    mockNoConfig(scope);
    scope
      .post('/repos/o/r/issues/comments/900/reactions')
      .times(2)
      .reply(201, {})
      .get('/repos/o/r/collaborators/alice/permission')
      .reply(200, { permission: 'write' })
      .get('/repos/o/r/pulls/7')
      .reply(200, pull())
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [
        { id: 2, body: `${marker}\nforged`, user: { type: 'User' } },
      ])
      .post('/repos/o/r/issues/7/comments', (body) => {
        replies.push(body.body);
        return true;
      })
      .reply(201, { id: 3 });

    await receive(issueCommentPayload('/approve-visuals'));

    expect(scope.isDone()).toBe(true);
    expect(replies[0]).toMatch(/no visual regression report/);
  });

  const refusedWith = async (
    prOverrides: Record<string, unknown>,
    comments: unknown[],
  ) => {
    const replies: string[] = [];
    const scope = nock(API);
    mockAuth(scope);
    mockNoConfig(scope);
    scope
      .post('/repos/o/r/issues/comments/900/reactions')
      .times(2)
      .reply(201, {})
      .get('/repos/o/r/collaborators/alice/permission')
      .reply(200, { permission: 'write' })
      .get('/repos/o/r/pulls/7')
      .reply(200, pull(prOverrides))
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .optionally()
      .reply(200, comments)
      .post('/repos/o/r/issues/7/comments', (body) => {
        replies.push(body.body);
        return true;
      })
      .reply(201, { id: 3 });
    await receive(issueCommentPayload('/approve-visuals'));
    expect(scope.isDone()).toBe(true);
    nock.cleanAll();
    return replies[0];
  };

  it('does not trust a marker written by another app, even one listed first', async () => {
    const forged = {
      id: 1,
      body: `${marker}\nforged`,
      user: { type: 'Bot', login: 'github-actions[bot]' },
      performed_via_github_app: { id: 15368 },
    };
    expect(await refusedWith({}, [forged])).toMatch(
      /no visual regression report/,
    );
  });

  it('refuses on a closed pull request', async () => {
    expect(await refusedWith({ state: 'closed' }, [])).toMatch(/not open/);
  });

  it('refuses a report that does not list its artifacts', async () => {
    const old = renderMarker({ runId: 555, attempt: 1, sha: HEAD_SHA });
    expect(await refusedWith({}, [appComment(2, `${old}\nold`)])).toMatch(
      /which artifacts/,
    );
  });

  it('refuses when the report points at a run of another branch', async () => {
    const replies: string[] = [];
    const scope = nock(API);
    mockAuth(scope);
    mockNoConfig(scope);
    scope
      .post('/repos/o/r/issues/comments/900/reactions')
      .times(2)
      .reply(201, {})
      .get('/repos/o/r/collaborators/alice/permission')
      .reply(200, { permission: 'write' })
      .get('/repos/o/r/pulls/7')
      .reply(200, pull())
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [appComment(2, `${marker}\nold`)]);
    mockWorkflowRun(scope, { head_branch: 'someone-elses' });
    scope
      .post('/repos/o/r/issues/7/comments', (body) => {
        replies.push(body.body);
        return true;
      })
      .reply(201, { id: 3 });

    await receive(issueCommentPayload('/approve-visuals'));

    expect(scope.isDone()).toBe(true);
    expect(replies[0]).toMatch(/nothing was committed.*different branch/);
  });

  describe('name selection that matches nothing', () => {
    const twoPlatforms = () =>
      failingArtifactZip(
        manifest([
          entry(),
          entry({
            images: {
              baseline: { path: 'other/home_#0.png', width: 10, height: 10 },
              actual: {
                path: 'other/home_#0.actual.png',
                width: 10,
                height: 10,
              },
              diff: { path: null },
            },
            target: {
              os: { name: 'darwin' },
              arch: 'arm64',
              browser: { name: 'chrome', version: '130' },
            },
          }),
        ]),
      );

    /** Runs a command that selects no screenshot; returns the reactions and the replies of the app. */
    const run = async (body: string, zip?: Buffer) => {
      const reactions: string[] = [];
      const replies: string[] = [];
      const scope = nock(API);
      mockAuth(scope);
      mockNoConfig(scope);
      scope
        .post('/repos/o/r/issues/comments/900/reactions', (b) => {
          reactions.push(b.content);
          return true;
        })
        .times(2)
        .reply(201, {})
        .get('/repos/o/r/collaborators/alice/permission')
        .reply(200, { permission: 'write' })
        .get('/repos/o/r/pulls/7')
        .reply(200, pull())
        .get('/repos/o/r/issues/7/comments')
        .query(true)
        // a run with nothing open reads the comments one more time
        .times(3)
        .optionally()
        .reply(200, [appComment(2, `${marker}\nold`)]);
      mockWorkflowRun(scope);
      mockArtifact(scope);
      scope
        .get('/repos/o/r/git/ref/heads%2Ffeat%2Fx')
        .reply(200, { object: { sha: HEAD_SHA } })
        .get(`/repos/o/r/commits/${HEAD_SHA}/check-runs`)
        .query(true)
        .times(6)
        .optionally()
        .reply(200, {
          total_count: 1,
          check_runs: [{ id: 70, external_id: '555.1' }],
        })
        .patch('/repos/o/r/check-runs/70')
        .reply(200, {})
        // one check per screenshot is created by the republished report
        .post('/repos/o/r/check-runs')
        .times(2)
        .optionally()
        .reply(201, { id: 80 })
        .patch('/repos/o/r/issues/comments/2')
        .reply(200, {})
        .post('/repos/o/r/issues/7/comments', (b) => {
          replies.push(b.body);
          return true;
        })
        .reply(201, { id: 3 });
      await receive(issueCommentPayload(body), zip);
      return { reactions, replies, scope };
    };

    const created = () =>
      failingArtifactZip(
        manifest([
          entry({ name: 'new_#0', status: 'created' }),
          entry({ status: 'passed' }),
        ]),
      );

    it('says why nothing was approved when the run has nothing to approve', async () => {
      const { reactions, replies, scope } = await run(
        '/approve-visuals',
        created(),
      );
      expect(scope.isDone()).toBe(true);
      expect(reactions).toEqual(['eyes', 'confused']);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain(
        '@alice nothing was committed: there is nothing to approve in this run, because no screenshot failed or is missing a baseline (1 created, 1 passed).',
      );
    });

    it('explains a named screenshot that has nothing to approve', async () => {
      const { replies, scope } = await run(
        '/approve-visuals `new_#0`',
        created(),
      );
      expect(scope.isDone()).toBe(true);
      expect(replies[0]).toContain('@alice nothing was committed.');
      expect(replies[0]).toContain(
        'the run created this baseline instead of comparing it, so there is nothing to approve',
      );
    });

    it('tells the user that an unknown name matches no screenshot', async () => {
      const { reactions, replies, scope } = await run(
        '/approve-visuals `nope`',
      );
      expect(scope.isDone()).toBe(true);
      expect(reactions).toEqual(['eyes', 'confused']);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain('@alice nothing was committed.');
      expect(replies[0]).toContain('- `nope`: no such screenshot in this run');
    });

    it('tells the user that a bare name shared by several platforms is ambiguous and nothing was approved', async () => {
      const { reactions, replies, scope } = await run(
        '/approve-visuals `home_#0`',
        twoPlatforms(),
      );
      expect(scope.isDone()).toBe(true);
      expect(reactions).toEqual(['eyes', 'confused']);
      expect(replies[0]).toContain('@alice nothing was committed.');
      expect(replies[0]).toContain(
        '- `home_#0`: matches several screenshots, nothing was approved for it; use the full name as shown in the report',
      );
      expect(replies[0]).toContain('`name (linux / chrome)`');
    });
  });

  it('refuses a stale report and reports unknown names', async () => {
    const replies: string[] = [];
    const scope = nock(API);
    mockAuth(scope);
    mockNoConfig(scope);
    scope
      .post('/repos/o/r/issues/comments/900/reactions')
      .times(2)
      .reply(201, {})
      .get('/repos/o/r/collaborators/alice/permission')
      .reply(200, { permission: 'write' })
      .get('/repos/o/r/pulls/7')
      .reply(
        200,
        pull({
          head: { sha: OTHER_SHA, ref: 'feat/x', repo: { full_name: 'o/r' } },
        }),
      )
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [appComment(2, `${marker}\nold`)])
      .post('/repos/o/r/issues/7/comments', (body) => {
        replies.push(body.body);
        return true;
      })
      .reply(201, { id: 3 });

    await receive(issueCommentPayload('/approve-visuals'));

    expect(scope.isDone()).toBe(true);
    expect(replies[0]).toMatch(
      /report is for aaaaaaa but the branch is at bbbbbbb/,
    );
  });

  it('ignores comments that are not commands, bots and plain issues', async () => {
    const scope = nock(API);
    mockAuth(scope);
    mockNoConfig(scope);
    await receive(issueCommentPayload('looks good to me'));
    expect(scope.isDone()).toBe(true);

    const bot = nock(API);
    await receive(
      issueCommentPayload('/approve-visuals', {
        sender: { login: 'x[bot]', id: 2, type: 'Bot' },
      }),
    );
    await receive(
      issueCommentPayload('/approve-visuals', { issue: { number: 7 } }),
    );
    expect(bot.pendingMocks()).toEqual([]);
  });
});
