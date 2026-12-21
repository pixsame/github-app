import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { API } from './test-utils.js';
import { inspectPath } from './tree-guard.js';

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});
beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const repo = { owner: 'o', repo: 'r' };
const contents = (path: string) =>
  nock(API)
    .get(`/repos/o/r/contents/${encodeURIComponent(path)}`)
    .query(true);

describe('inspectPath', () => {
  it('reports a regular file with its blob sha', async () => {
    contents('a/b.png').reply(200, { type: 'file', sha: 'abc' });
    contents('a').reply(200, [{ type: 'file', path: 'a/b.png' }]);
    expect(await inspectPath(octokit, repo, 'h', 'a/b.png')).toEqual({
      state: 'file',
      sha: 'abc',
    });
  });

  it.each(['symlink', 'submodule'])(
    'blocks a %s in its place',
    async (type) => {
      contents('a/b.png').reply(200, { type, sha: 'abc' });
      expect(await inspectPath(octokit, repo, 'h', 'a/b.png')).toMatchObject({
        state: 'blocked',
        reason: expect.stringContaining(type),
      });
    },
  );

  it('blocks a symlink to a regular file, which the contents API reports as the target file', async () => {
    contents('a/b.png').reply(200, { type: 'file', sha: 'target-blob' });
    contents('a').reply(200, [{ type: 'symlink', path: 'a/b.png' }]);
    expect(await inspectPath(octokit, repo, 'h', 'a/b.png')).toEqual({
      state: 'blocked',
      reason: 'a symlink is in its place',
    });
  });

  it('blocks a file the parent listing does not show', async () => {
    contents('a/b.png').reply(200, { type: 'file', sha: 'abc' });
    contents('a').reply(200, [{ type: 'file', path: 'a/other.png' }]);
    expect(await inspectPath(octokit, repo, 'h', 'a/b.png')).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('could not be confirmed'),
    });
  });

  it('confirms a root-level file through the root listing', async () => {
    contents('b.png').reply(200, { type: 'file', sha: 'abc' });
    nock(API)
      .get('/repos/o/r/contents')
      .query(true)
      .reply(200, [{ type: 'file', path: 'b.png' }]);
    expect(await inspectPath(octokit, repo, 'h', 'b.png')).toEqual({
      state: 'file',
      sha: 'abc',
    });
  });

  it('blocks a directory in its place', async () => {
    contents('a/b.png').reply(200, [{ type: 'file' }]);
    expect(await inspectPath(octokit, repo, 'h', 'a/b.png')).toMatchObject({
      state: 'blocked',
    });
  });

  it('accepts a new file in an existing directory', async () => {
    contents('a/b.png').reply(404, {});
    contents('a').reply(200, []);
    expect(await inspectPath(octokit, repo, 'h', 'a/b.png')).toEqual({
      state: 'missing',
    });
  });

  it('climbs over missing directories to the nearest existing one', async () => {
    contents('a/b/c.png').reply(404, {});
    contents('a/b').reply(404, {});
    contents('a').reply(200, []);
    expect(await inspectPath(octokit, repo, 'h', 'a/b/c.png')).toEqual({
      state: 'missing',
    });
  });

  it('blocks a path below a symlink or a file', async () => {
    contents('link/b.png').reply(404, {});
    contents('link').reply(200, { type: 'symlink', sha: 'abc' });
    expect(await inspectPath(octokit, repo, 'h', 'link/b.png')).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('not a directory'),
    });
  });

  it('accepts a new file at the repository root', async () => {
    contents('b.png').reply(404, {});
    expect(await inspectPath(octokit, repo, 'h', 'b.png')).toEqual({
      state: 'missing',
    });
  });

  it('passes other API errors on', async () => {
    contents('b.png').reply(500, {});
    await expect(inspectPath(octokit, repo, 'h', 'b.png')).rejects.toThrow();
  });
});
