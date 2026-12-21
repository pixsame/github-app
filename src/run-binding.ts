import type { ProbotOctokit } from 'probot';
import type { PrInfo } from './pr.js';

/** Workflow triggers the app reports on (same set as the `workflow_run` handler). */
export const REPORTED_EVENTS = new Set([
  'pull_request',
  'pull_request_target',
  'push',
]);

type RunLike = {
  head_sha: string;
  head_branch: string | null;
  event: string;
  run_attempt?: number;
  status?: string | null;
  repository?: { full_name: string } | null;
  head_repository?: { full_name: string } | null;
};

/**
 * Why a workflow run may not feed an approval on `pr`, or `null`. The run must
 * be a run of this repository for exactly the commit the report named, come
 * from the PR's own head repository and branch (so a fork run or a run of a
 * different branch with the same commit cannot stand in for it). It must also
 * be the attempt the report was made for and have finished: a newer or still
 * running attempt means the report is out of date.
 */
export const checkRunBinding = (
  run: RunLike,
  expected: { repository: string; headSha: string; attempt: number },
  pr: Pick<PrInfo, 'headRef' | 'headRepo' | 'isFork'>,
): string | null => {
  if (run.repository && run.repository.full_name !== expected.repository) {
    return 'the workflow run belongs to another repository';
  }
  if (run.head_sha !== expected.headSha) {
    return 'the workflow run was made for another commit';
  }
  if (run.run_attempt !== expected.attempt) {
    return run.run_attempt !== undefined && run.run_attempt > expected.attempt
      ? `the workflow run was re-run (attempt ${run.run_attempt}); the report is for attempt ${expected.attempt}`
      : `the workflow run is not at attempt ${expected.attempt}`;
  }
  if (run.status !== 'completed') {
    return 'the workflow run has not completed';
  }
  if (!REPORTED_EVENTS.has(run.event)) {
    return `the workflow run was triggered by \`${run.event}\``;
  }
  if (pr.isFork || !pr.headRepo) {
    return 'the pull request comes from a fork';
  }
  if (run.head_repository?.full_name !== pr.headRepo) {
    return 'the workflow run was made for a different repository than the pull request branch';
  }
  if (run.head_branch !== pr.headRef) {
    return 'the workflow run was made for a different branch than the pull request';
  }
  return null;
};

/** Fetches the run from the API and checks it with {@link checkRunBinding}. */
export const verifyRunForApproval = async (
  octokit: ProbotOctokit,
  loc: {
    owner: string;
    repo: string;
    runId: number;
    attempt: number;
    headSha: string;
  },
  pr: Pick<PrInfo, 'headRef' | 'headRepo' | 'isFork'>,
): Promise<string | null> => {
  const { data } = await octokit.rest.actions.getWorkflowRun({
    owner: loc.owner,
    repo: loc.repo,
    run_id: loc.runId,
  });
  return checkRunBinding(
    data,
    {
      repository: `${loc.owner}/${loc.repo}`,
      headSha: loc.headSha,
      attempt: loc.attempt,
    },
    pr,
  );
};
