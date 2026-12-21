import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { canApprove } from './permissions.js';
import { API } from './test-utils.js';

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});
beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const level = (permission: string, role_name?: string) =>
  nock(API)
    .get('/repos/o/r/collaborators/alice/permission')
    .reply(200, { permission, role_name });

describe('canApprove', () => {
  it.each(['admin', 'maintain', 'write'])('allows %s', async (permission) => {
    level(permission);
    expect(await canApprove(octokit, 'o', 'r', { login: 'alice' })).toBe(true);
  });

  it.each(['read', 'triage', 'none'])('refuses %s', async (permission) => {
    level(permission);
    expect(await canApprove(octokit, 'o', 'r', { login: 'alice' })).toBe(false);
  });

  it('refuses bots without asking GitHub', async () => {
    expect(
      await canApprove(octokit, 'o', 'r', { login: 'x[bot]', type: 'Bot' }),
    ).toBe(false);
  });

  it('refuses when the permission lookup fails', async () => {
    nock(API).get('/repos/o/r/collaborators/alice/permission').reply(500, {});
    expect(await canApprove(octokit, 'o', 'r', { login: 'alice' })).toBe(false);
  });
});
