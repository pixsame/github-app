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

/** Type of the tree entry at `path` (as `ref` lists it in its parent directory), or `null` when the listing does not show it. */
const entryType = async (
  octokit: ProbotOctokit,
  repoRef: RepoRef,
  ref: string,
  path: string,
): Promise<string | null> => {
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const listing = await lookup(octokit, repoRef, ref, parent);
  if (!Array.isArray(listing)) return null;
  return listing.find((item) => item.path === path)?.type ?? null;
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
    if (data.type !== 'file') {
      return { state: 'blocked', reason: `a ${data.type} is in its place` };
    }
    // For a symlink to a regular file the contents API answers with the
    // *target* file, so `type: 'file'` proves nothing. A directory listing
    // reports the entry itself, which tells a symlink (mode 120000) apart.
    const kind = await entryType(octokit, repoRef, ref, path);
    if (kind !== 'file') {
      return {
        state: 'blocked',
        reason:
          kind === 'symlink'
            ? 'a symlink is in its place'
            : 'it could not be confirmed to be a regular file',
      };
    }
    return { state: 'file', sha: data.sha };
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
