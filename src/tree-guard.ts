import type { ProbotOctokit } from 'probot';
import type { RepoRef } from './comment.js';

export type PathState =
  | { state: 'file'; sha: string }
  /** Nothing at the path and every existing ancestor is a plain directory. */
  | { state: 'missing' }
  /** A symlink, submodule or directory sits at the path or at an ancestor. */
  | { state: 'blocked'; reason: string };

const isNotFound = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { status?: number }).status === 404;

const lookup = async (
  octokit: ProbotOctokit,
  { owner, repo }: RepoRef,
  ref: string,
  path: string,
) => {
  try {
    const { data } = await octokit.rest.repos.getContent({
      owner,
      repo,
      path,
      ref,
    });
    return data;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
};

/**
 * What a baseline write would hit at `ref`: an existing regular file (the
 * normal case), nothing, or something that must not be replaced (a symlink or
 * submodule at the path, a directory in its place, a symlink or file where a
 * parent directory should be). The Git Data API would silently replace such
 * entries when a tree is written.
 */
export const inspectPath = async (
  octokit: ProbotOctokit,
  repoRef: RepoRef,
  ref: string,
  path: string,
): Promise<PathState> => {
  const data = await lookup(octokit, repoRef, ref, path);
  if (data) {
    if (Array.isArray(data)) {
      return { state: 'blocked', reason: 'a directory is in its place' };
    }
    return data.type === 'file'
      ? { state: 'file', sha: data.sha }
      : { state: 'blocked', reason: `a ${data.type} is in its place` };
  }
  // missing: climb to the nearest existing ancestor, which must be a directory
  let dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  while (dir) {
    const parent = await lookup(octokit, repoRef, ref, dir);
    if (parent) {
      return Array.isArray(parent)
        ? { state: 'missing' }
        : { state: 'blocked', reason: `\`${dir}\` is not a directory` };
    }
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  }
  return { state: 'missing' };
};
