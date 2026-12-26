import type { ProbotOctokit } from 'probot';

export type RepoRef = { owner: string; repo: string };

/**
 * Creates or edits the app's single report comment on a PR, found by `marker`.
 * Only a comment made through this very app (`appId`) is ever edited; anyone
 * else's comment carrying the marker is ignored and a new one is created.
 */
export const upsertComment = async (
  octokit: ProbotOctokit,
  { owner, repo }: RepoRef,
  prNumber: number,
  marker: string,
  body: string,
  appId: number | undefined,
): Promise<{ id: number; created: boolean }> => {
  const existing = await findComment(
    octokit,
    { owner, repo },
    prNumber,
    marker,
    appId,
  );
  if (existing) {
    await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body,
    });
    return { id: existing.id, created: false };
  }
  const { data } = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: prNumber,
    body,
  });
  return { id: Number(data.id), created: true };
};

/**
 * The app id is `APP_ID`; GitHub sets `performed_via_github_app.id` of a
 * comment to the id of the app that made it, which a user cannot forge.
 */
export const parseAppId = (value: string | undefined): number | undefined => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : undefined;
};

/** A comment made through this app (`appId`), not by a person, another bot or another app that copied the marker. */
export const isOwnAppComment = (
  user: { type?: string } | null | undefined,
  viaApp: { id?: number } | null | undefined,
  appId: number | undefined,
): boolean =>
  appId !== undefined && user?.type === 'Bot' && viaApp?.id === appId;

export const findComment = async (
  octokit: ProbotOctokit,
  { owner, repo }: RepoRef,
  prNumber: number,
  marker: string,
  appId: number | undefined,
): Promise<{ id: number; body: string } | null> => {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  });
  // anyone can write the marker text into a comment; only this app's own comment is the report
  const mine = comments.find(
    (c) =>
      isOwnAppComment(c.user, c.performed_via_github_app, appId) &&
      c.body?.includes(marker),
  );
  return mine ? { id: Number(mine.id), body: mine.body ?? '' } : null;
};

export type Reaction = 'eyes' | 'rocket' | 'confused' | '-1' | '+1';

export const react = async (
  octokit: ProbotOctokit,
  { owner, repo }: RepoRef,
  commentId: number,
  content: Reaction,
) => {
  await octokit.rest.reactions.createForIssueComment({
    owner,
    repo,
    comment_id: commentId,
    content,
  });
};

export const reply = async (
  octokit: ProbotOctokit,
  { owner, repo }: RepoRef,
  prNumber: number,
  body: string,
) => {
  await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: prNumber,
    body,
  });
};
