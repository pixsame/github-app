import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { API, HEAD_SHA, mockRepoTree } from './test-utils.js';
import { dirHasPng, inspectPath, newTreeCache } from './tree-guard.js';

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});
beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const repo = { owner: 'o', repo: 'r' };
const inspect = (path: string) => inspectPath(octokit, repo, HEAD_SHA, path);

// the throwaway repository measured against real GitHub: the git tree API lists
// a symlink to a file and a symlink to a directory both as mode 120000
const REAL_REPO = {
  'real.png': '100644',
  'dir/a.png': '100644',
  'link-file.png': '120000',
  'link-nested.png': '120000',
  'link-dir': '120000',
};

describe('inspectPath', () => {
  it('reports a regular file with its blob sha', async () => {
    mockRepoTree({ ...REAL_REPO, 'dir/b.png': { mode: '100644', sha: 'abc' } });
    expect(await inspect('dir/b.png')).toEqual({ state: 'file', sha: 'abc' });
    expect(await inspect('real.png')).toMatchObject({ state: 'file' });
    expect(await inspect('dir/a.png')).toMatchObject({ state: 'file' });
  });

  it('accepts an executable file', async () => {
    mockRepoTree({ 'a.png': { mode: '100755', sha: 'x' } });
    expect(await inspect('a.png')).toEqual({ state: 'file', sha: 'x' });
  });

  it.each(['link-file.png', 'link-nested.png'])(
    'blocks the symlink to a regular file %s',
    async (path) => {
      mockRepoTree(REAL_REPO);
      expect(await inspect(path)).toEqual({
        state: 'blocked',
        reason: 'a symlink is in its place',
      });
    },
  );

  it('blocks a symlink to a directory and a path below it', async () => {
    mockRepoTree(REAL_REPO);
    expect(await inspect('link-dir')).toMatchObject({
      state: 'blocked',
      reason: 'a symlink is in its place',
    });
    expect(await inspect('link-dir/a.png')).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('`link-dir` is not a directory'),
    });
  });

  it('blocks a submodule in its place', async () => {
    mockRepoTree({ 'a/b.png': '160000' });
    expect(await inspect('a/b.png')).toEqual({
      state: 'blocked',
      reason: 'a submodule is in its place',
    });
  });

  it('blocks a directory in its place', async () => {
    mockRepoTree({ 'a/b.png/c.png': '100644' });
    expect(await inspect('a/b.png')).toEqual({
      state: 'blocked',
      reason: 'a directory is in its place',
    });
  });

  it('blocks a path below a regular file', async () => {
    mockRepoTree({ 'a/b.png': '100644' });
    expect(await inspect('a/b.png/c.png')).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('`a/b.png` is not a directory'),
    });
  });

  it('reports missing files, below missing directories as well', async () => {
    mockRepoTree(REAL_REPO);
    expect(await inspect('dir/new.png')).toEqual({ state: 'missing' });
    expect(await inspect('nothing/x.png')).toEqual({ state: 'missing' });
    expect(await inspect('nothing/deeper/x.png')).toEqual({
      state: 'missing',
    });
    expect(await inspect('new.png')).toEqual({ state: 'missing' });
  });

  it('looks every tree up once per cache', async () => {
    const { requests } = mockRepoTree(REAL_REPO);
    const cache = newTreeCache();
    await inspectPath(octokit, repo, HEAD_SHA, 'dir/a.png', cache);
    await inspectPath(octokit, repo, HEAD_SHA, 'dir/b.png', cache);
    await dirHasPng(octokit, repo, HEAD_SHA, 'dir/c.png', cache);
    expect(requests).toEqual(['commit', 'tree-0', 'tree-dir']);
  });

  it('does not decide on a truncated listing that lacks the entry', async () => {
    nock(API)
      .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
      .reply(200, { tree: { sha: 't0' } })
      .get('/repos/o/r/git/trees/t0')
      .query(true)
      .reply(200, { sha: 't0', tree: [], truncated: true });
    expect(await inspect('a.png')).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('too large'),
    });
  });

  it('passes API errors on', async () => {
    nock(API)
      .get(`/repos/o/r/git/commits/${HEAD_SHA}`)
      .reply(500, { message: 'boom' });
    await expect(inspect('b.png')).rejects.toThrow();
  });
});

describe('dirHasPng', () => {
  const has = (path: string) => dirHasPng(octokit, repo, HEAD_SHA, path);

  it('is true next to a regular .png and false otherwise', async () => {
    mockRepoTree({
      ...REAL_REPO,
      'docs/readme.md': '100644',
      'upper/A.PNG': '100644',
      'links/x.png': '120000',
    });
    expect(await has('dir/new.png')).toBe(true);
    expect(await has('real-new.png')).toBe(true);
    expect(await has('upper/new.png')).toBe(true);
    expect(await has('docs/new.png')).toBe(false);
    // a symlink named .png is not a screenshot
    expect(await has('links/new.png')).toBe(false);
    expect(await has('nothing/new.png')).toBe(false);
    expect(await has('link-dir/new.png')).toBe(false);
  });
});
