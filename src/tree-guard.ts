import type { ProbotOctokit } from 'probot';
import type { RepoRef } from './comment.js';

export type PathState =
  | { state: 'file'; sha: string }
  /** Nothing at the path and every existing ancestor is a plain directory. */
  | { state: 'missing' }
  /** A symlink, submodule or directory sits at the path or at an ancestor. */
  | { state: 'blocked'; reason: string };

type TreeEntry = { path?: string; mode?: string; type?: string; sha?: string };
type Listing = { entries: TreeEntry[]; truncated: boolean };

/**
 * Memoises the tree lookups of one approval: the root tree of the commit and
 * every directory listing by tree sha, so several baselines in the same
 * directory cost one request.
 */
export type TreeCache = {
  roots: Map<string, Promise<string>>;
  trees: Map<string, Promise<Listing>>;
};

export const newTreeCache = (): TreeCache => ({
  roots: new Map(),
  trees: new Map(),
});

const memo = <T>(
  map: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> => {
  const hit = map.get(key);
  if (hit) return hit;
  const pending = load();
  map.set(key, pending);
  // do not keep a failed lookup
  pending.catch(() => map.delete(key));
  return pending;
};

const listDir = (
  octokit: ProbotOctokit,
  { owner, repo }: RepoRef,
  cache: TreeCache,
  treeSha: string,
): Promise<Listing> =>
  memo(cache.trees, treeSha, async () => {
    const { data } = await octokit.rest.git.getTree({
      owner,
      repo,
      tree_sha: treeSha,
    });
    return { entries: data.tree, truncated: Boolean(data.truncated) };
  });

const rootTree = (
  octokit: ProbotOctokit,
  { owner, repo }: RepoRef,
  cache: TreeCache,
  ref: string,
): Promise<string> =>
  memo(cache.roots, ref, async () => {
    const { data } = await octokit.rest.git.getCommit({
      owner,
      repo,
      commit_sha: ref,
    });
    return data.tree.sha;
  });

type Located =
  | { kind: 'blocked'; reason: string }
  /** An ancestor directory does not exist. */
  | { kind: 'no-parent' }
  | {
      kind: 'parent';
      listing: Listing;
      entry: TreeEntry | undefined;
    };

const isRegularBlob = (entry: TreeEntry): boolean =>
  entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755');

const describeEntry = (entry: TreeEntry): string => {
  if (entry.mode === '120000') return 'a symlink';
  if (entry.mode === '160000' || entry.type === 'commit') {
    return 'a submodule';
  }
  if (entry.type === 'tree') return 'a directory';
  if (isRegularBlob(entry)) return 'a file';
  return 'something that is not a regular file';
};

/** Walks `path` through the git trees of `ref`, one listing per directory level. */
const locate = async (
  octokit: ProbotOctokit,
  repoRef: RepoRef,
  ref: string,
  path: string,
  cache: TreeCache,
): Promise<Located> => {
  const segments = path.split('/');
  const name = segments.pop() as string;
  let treeSha = await rootTree(octokit, repoRef, cache, ref);
  let walked = '';
  for (const segment of segments) {
    walked = walked ? `${walked}/${segment}` : segment;
    const listing = await listDir(octokit, repoRef, cache, treeSha);
    const entry = listing.entries.find((e) => e.path === segment);
    if (!entry) {
      return listing.truncated
        ? {
            kind: 'blocked',
            reason: `the listing of the directory above \`${walked}\` is too large to verify`,
          }
        : { kind: 'no-parent' };
    }
    if (entry.type !== 'tree' || entry.mode !== '040000' || !entry.sha) {
      return {
        kind: 'blocked',
        reason: `\`${walked}\` is not a directory (${describeEntry(entry)} is in its place)`,
      };
    }
    treeSha = entry.sha;
  }
  const listing = await listDir(octokit, repoRef, cache, treeSha);
  return {
    kind: 'parent',
    listing,
    entry: listing.entries.find((e) => e.path === name),
  };
};

/**
 * What a baseline write would hit at `ref`: an existing regular file (the
 * normal case), nothing, or something that must not be replaced (a symlink or
 * submodule at the path, a directory in its place, a symlink or file where a
 * parent directory should be). The Git Data API would silently replace such
 * entries when a tree is written.
 *
& (mode and type), the only source that
 * tells a symlink to a file from the file itself: the contents API answers
 * with the target for it, both directly and in directory listings.
 */
export const inspectPath = async (
  octokit: ProbotOctokit,
  repoRef: RepoRef,
  ref: string,
  path: string,
  cache: TreeCache = newTreeCache(),
): Promise<PathState> => {
  const found = await locate(octokit, repoRef, ref, path, cache);
  if (found.kind === 'blocked') {
    return { state: 'blocked', reason: found.reason };
  }
  if (found.kind === 'no-parent') return { state: 'missing' };
  const { entry, listing } = found;
  if (!entry) {
    return listing.truncated
      ? {
          state: 'blocked',
          reason: 'the directory listing is too large to verify',
        }
      : { state: 'missing' };
  }
  if (!isRegularBlob(entry) || !entry.sha) {
    return {
      state: 'blocked',
      reason: `${describeEntry(entry)} is in its place`,
    };
  }
  return { state: 'file', sha: entry.sha };
};

/** Whether the directory of `path` at `ref` already holds at least one `.png` file (no extra request after `inspectPath`). */
export const dirHasPng = async (
  octokit: ProbotOctokit,
  repoRef: RepoRef,
  ref: string,
  path: string,
  cache: TreeCache = newTreeCache(),
): Promise<boolean> => {
  const found = await locate(octokit, repoRef, ref, path, cache);
  return (
    found.kind === 'parent' &&
    found.listing.entries.some(
      (e) => isRegularBlob(e) && (e.path ?? '').toLowerCase().endsWith('.png'),
    )
  );
};
