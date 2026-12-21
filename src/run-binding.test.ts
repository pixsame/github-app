import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checkRunBinding, verifyRunForApproval } from './run-binding.js';
import { API, HEAD_SHA, OTHER_SHA, workflowRunData } from './test-utils.js';

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});
beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const pr = { headRef: 'feat/x', headRepo: 'o/r', isFork: false };
const expected = { repository: 'o/r', headSha: HEAD_SHA, attempt: 1 };
const run = workflowRunData();

describe('checkRunBinding', () => {
  it('accepts a run of the PR branch for the reported commit', () => {
    expect(checkRunBinding(run, expected, pr)).toBeNull();
  });

  it('refuses another commit, repository, event, branch or head repository', () => {
    expect(
      checkRunBinding({ ...run, head_sha: OTHER_SHA }, expected, pr),
    ).toMatch(/another commit/);
    expect(
      checkRunBinding(
        { ...run, repository: { full_name: 'x/y' } },
        expected,
        pr,
      ),
    ).toMatch(/another repository/);
    expect(
      checkRunBinding({ ...run, event: 'workflow_dispatch' }, expected, pr),
    ).toMatch(/workflow_dispatch/);
    expect(
      checkRunBinding({ ...run, head_branch: 'other' }, expected, pr),
    ).toMatch(/different branch/);
    expect(
      checkRunBinding(
        { ...run, head_repository: { full_name: 'fork/r' } },
        expected,
        pr,
      ),
    ).toMatch(/different repository/);
  });

  it('refuses a re-run, an unknown attempt and a run that has not completed', () => {
    expect(checkRunBinding({ ...run, run_attempt: 2 }, expected, pr)).toMatch(
      /re-run \(attempt 2\)/,
    );
    expect(
      checkRunBinding({ ...run, run_attempt: undefined }, expected, pr),
    ).toMatch(/not at attempt 1/);
    expect(
      checkRunBinding({ ...run, status: 'in_progress' }, expected, pr),
    ).toMatch(/not completed/);
    expect(checkRunBinding({ ...run, status: null }, expected, pr)).toMatch(
      /not completed/,
    );
  });

  it('refuses fork pull requests and deleted head repositories', () => {
    expect(checkRunBinding(run, expected, { ...pr, isFork: true })).toMatch(
      /fork/,
    );
    expect(checkRunBinding(run, expected, { ...pr, headRepo: null })).toMatch(
      /fork/,
    );
  });
});

describe('verifyRunForApproval', () => {
  const loc = {
    owner: 'o',
    repo: 'r',
    runId: 555,
    attempt: 1,
    headSha: HEAD_SHA,
  };

  it('reads the run from the API', async () => {
    nock(API).get('/repos/o/r/actions/runs/555').twice().reply(200, run);
    expect(await verifyRunForApproval(octokit, loc, pr)).toBeNull();
    expect(
      await verifyRunForApproval(octokit, { ...loc, headSha: OTHER_SHA }, pr),
    ).toMatch(/another commit/);
  });
});
