import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  findComment,
  parseAppId,
  react,
  reply,
  upsertComment,
} from './comment.js';
import { API } from './test-utils.js';

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});
const repo = { owner: 'o', repo: 'r' };

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

describe('comments', () => {
  it('creates the report comment when none carries the marker', async () => {
    nock(API)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [{ id: 1, body: 'unrelated' }])
      .post('/repos/o/r/issues/7/comments', { body: '<!-- m --> hello' })
      .reply(201, { id: 2 });
    expect(
      await upsertComment(
        octokit,
        repo,
        7,
        '<!-- m -->',
        '<!-- m --> hello',
        123,
      ),
    ).toEqual({ id: 2, created: true });
  });

  it('edits the existing report comment', async () => {
    nock(API)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [
        { id: 1, body: 'x' },
        {
          id: 5,
          body: 'old <!-- m --> text',
          user: { type: 'Bot' },
          performed_via_github_app: { id: 123 },
        },
      ])
      .patch('/repos/o/r/issues/comments/5', { body: 'new' })
      .reply(200, { id: 5 });
    expect(
      await upsertComment(octokit, repo, 7, '<!-- m -->', 'new', 123),
    ).toEqual({
      id: 5,
      created: false,
    });
    nock(API).get('/repos/o/r/issues/7/comments').query(true).reply(200, []);
    expect(await findComment(octokit, repo, 7, '<!-- m -->', 123)).toBeNull();
  });

  it('reacts and replies', async () => {
    nock(API)
      .post('/repos/o/r/issues/comments/9/reactions', { content: 'eyes' })
      .reply(201, {})
      .post('/repos/o/r/issues/7/comments', { body: 'hi' })
      .reply(201, { id: 3 });
    await react(octokit, repo, 9, 'eyes');
    await reply(octokit, repo, 7, 'hi');
    expect(nock.isDone()).toBe(true);
  });

  it('ignores a forged marker written by a person or by a bot that is not an app', async () => {
    nock(API)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .times(3)
      .reply(200, [
        { id: 1, body: '<!-- m --> mine', user: { type: 'User' } },
        { id: 2, body: '<!-- m --> mine', user: { type: 'Bot' } },
        {
          id: 3,
          body: '<!-- m --> mine',
          user: { type: 'User' },
          performed_via_github_app: { id: 1 },
        },
      ]);
    expect(await findComment(octokit, repo, 7, '<!-- m -->', 123)).toBeNull();
  });

  it('does not edit a forged comment but creates its own', async () => {
    nock(API)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [
        { id: 1, body: '<!-- m --> forged', user: { type: 'User' } },
      ])
      .post('/repos/o/r/issues/7/comments', { body: 'real' })
      .reply(201, { id: 2 });
    expect(
      await upsertComment(octokit, repo, 7, '<!-- m -->', 'real', 123),
    ).toEqual({
      id: 2,
      created: true,
    });
  });

  it('ignores a marker from a bot of another app, even one listed first', async () => {
    nock(API)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .times(2)
      .reply(200, [
        {
          id: 1,
          body: '<!-- m --> forged by github-actions',
          user: { type: 'Bot', login: 'github-actions[bot]' },
          performed_via_github_app: { id: 15368 },
        },
        {
          id: 2,
          body: '<!-- m --> real',
          user: { type: 'Bot' },
          performed_via_github_app: { id: 123 },
        },
      ]);
    expect(await findComment(octokit, repo, 7, '<!-- m -->', 123)).toEqual({
      id: 2,
      body: '<!-- m --> real',
    });
    // without a known app id nothing is trusted
    expect(
      await findComment(octokit, repo, 7, '<!-- m -->', undefined),
    ).toBeNull();
  });

  it('never edits a comment of another app', async () => {
    nock(API)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [
        {
          id: 1,
          body: '<!-- m --> forged',
          user: { type: 'Bot' },
          performed_via_github_app: { id: 15368 },
        },
      ])
      .post('/repos/o/r/issues/7/comments', { body: 'real' })
      .reply(201, { id: 2 });
    expect(
      await upsertComment(octokit, repo, 7, '<!-- m -->', 'real', 123),
    ).toEqual({ id: 2, created: true });
  });
});

describe('parseAppId', () => {
  it('accepts positive integers only', () => {
    expect(parseAppId('123')).toBe(123);
    expect(parseAppId(undefined)).toBeUndefined();
    expect(parseAppId('abc')).toBeUndefined();
    expect(parseAppId('0')).toBeUndefined();
  });
});
