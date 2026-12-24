import { createHash } from 'node:crypto';
import type { ProbotOctokit } from 'probot';
import type { RepoRef } from './comment.js';
import {
  APPROVAL_LIMITS,
  checkEntryBinding,
  checkEntryPaths,
  checkSnapshotDirs,
  checkImageBytes,
  oneLine,
} from './approval-guard.js';
import { renderTemplate } from './config.js';
import { displayName } from './report.js';
import {
  needsHuman,
  selectEntries,
  type MergedEntry,
  type MergedRun,
} from './manifest.js';
import {
  dirHasPng,
  inspectPath,
  newTreeCache,
  type PathState,
  type TreeCache,
} from './tree-guard.js';

export type Selection = 'all' | { keyHashes: string[] } | { names: string[] };

export type Actor = { login: string; id: number };

export type ApproveRequest = RepoRef & {
  branch: string;
  /** Head SHA the report was made for; the branch must still point at it. */
  expectedHeadSha: string;
  /** Workflow run the report was made for; manifests that name another run are refused. */
  runId?: number;
  selection: Selection;
  actor: Actor;
  commitMessage: string;
  runUrl: string;
  /** `snapshotDirs` of the config: when not empty, baselines outside them are refused. */
  snapshotDirs?: string[];
};

export type Skipped = { entry: MergedEntry; reason: string };

export type ApproveResult = {
  /** `null` when nothing had to be committed. */
  commitSha: string | null;
  approved: MergedEntry[];
  skipped: Skipped[];
  /** Names that matched no screenshot. */
  unknown: string[];
  /** Names that matched several screenshots; none of them was approved. */
  ambiguous: string[];
  /** The branch moved since the report; nothing was committed. */
  staleHead?: string;
};

export type ApproveDeps = {
  run: MergedRun;
  /** Bytes of the entry's `.actual.png` from the artifact, `null` when missing. */
  readActual: (entry: MergedEntry) => Promise<Buffer | null>;
};

/** Git's blob object id, equal to the tree entry sha GitHub reports for the file. */
export const gitBlobSha = (bytes: Buffer) =>
  createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');

/** A name for the commit message: one line that cannot read as a `Key: value` trailer when a template puts it at the start of a line. */
const commitName = (name: string): string =>
  oneLine(name).replace(/^([\w-]+)\s*:\s*/, '$1 - ');

/** Case-folded, Unicode-normalised form under which two paths may alias on a case-insensitive or normalising file system. */
export const pathKey = (path: string): string =>
  path.normalize('NFC').toLowerCase();

/**
 * Selects by the full name shown in the report (`displayName`). A name that
 * matches several entries (a bare name shared by several platforms) is
 * ambiguous and selects none of them.
 */
export const selectByName = (
  run: MergedRun,
  names: string[],
): { entries: MergedEntry[]; unknown: string[]; ambiguous: string[] } => {
  const entries = new Set<MergedEntry>();
  const unknown: string[] = [];
  const ambiguous: string[] = [];
  for (const name of names) {
    const exact = run.entries.filter((e) => displayName(e, run) === name);
    if (exact.length === 1) {
      entries.add(exact[0] as MergedEntry);
    } else if (exact.length > 1) {
      ambiguous.push(name);
    } else if (run.entries.some((e) => e.entry.name === name)) {
      // the bare name of a screenshot that is shown with its platform
      ambiguous.push(name);
    } else {
      unknown.push(name);
    }
  }
  return { entries: [...entries], unknown, ambiguous };
};

export const renderCommitMessage = (
  template: string,
  vars: { count: number; names: string[]; user: string; run: string },
) =>
  renderTemplate(template, {
    count: vars.count,
    // names come from the manifest: one line, and never a `Key:` trailer lookalike
    names: vars.names.map(commitName).join(', '),
    user: oneLine(vars.user),
    run: vars.run,
  });

// one approval at a time per branch within this process
const locks = new Map<string, Promise<unknown>>();
const withLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const previous = locks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(fn);
  locks.set(key, current);
  try {
    return await current;
  } finally {
    if (locks.get(key) === current) locks.delete(key);
  }
};

const isUnprocessable = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { status?: number }).status === 422;

export const UNFAMILIAR_REASON =
  'new baseline in a directory without any screenshots yet; approve it by name or with its own button so the location gets a look';

/**
 * A NEW baseline (nothing at the path yet) in a directory that holds no `.png`
 * at the PR head is an unfamiliar location: a manifest naming a surprising
 * destination would otherwise ride along with "approve all". Updating an
 * existing baseline, or adding one next to other screenshots, is familiar, and
 * so is anything below a configured `snapshotDirs` entry (the owner named
 * those). Decided from the git trees already read for `inspectPath`.
 */
export const isUnfamiliarLocation = async (
  octokit: ProbotOctokit,
  repoRef: RepoRef,
  ref: string,
  path: string,
  found: PathState,
  snapshotDirs: readonly string[] | undefined,
  cache: TreeCache,
): Promise<boolean> => {
  if (found.state !== 'missing') return false;
  if (snapshotDirs?.length && checkSnapshotDirs(path, snapshotDirs) === null) {
    return false;
  }
  return !(await dirHasPng(octokit, repoRef, ref, path, cache));
};

/** Why a screenshot with this status has nothing to approve, in words for the person who asked. */
export const notApprovable = (status: string): string => {
  switch (status) {
    case 'passed':
      return 'it passed, so there is nothing to approve';
    case 'created':
      return 'the run created this baseline instead of comparing it, so there is nothing to approve';
    case 'updated':
      return 'the run already updated this baseline, so there is nothing to approve';
    case 'approved':
      return 'it is already marked approved in the run, so there is nothing to approve';
    default:
      return `its status is \`${status}\`, which needs no approval`;
  }
};

/**
 * Key hashes of the entries "approve all" would leave out as an unfamiliar
 * location, for the report. A failed lookup flags nothing (approval repeats
 * the check).
 */
export const unfamiliarKeyHashes = async (
  octokit: ProbotOctokit,
  repoRef: RepoRef,
  ref: string,
  entries: readonly MergedEntry[],
  snapshotDirs: readonly string[] | undefined,
): Promise<Set<string>> => {
  const cache = newTreeCache();
  const flagged = new Set<string>();
  for (const merged of entries.slice(0, APPROVAL_LIMITS.maxFiles)) {
    const path = merged.repoPaths.baseline;
    if (
      !path ||
      merged.unapprovableReason ||
      !needsHuman(merged.entry.status) ||
      // refused by the path rules whatever the person picks: not a location to look at
      checkEntryPaths(merged, snapshotDirs ?? [])
    ) {
      continue;
    }
    const unfamiliar = await inspectPath(octokit, repoRef, ref, path, cache)
      .then((found) =>
        isUnfamiliarLocation(
          octokit,
          repoRef,
          ref,
          path,
          found,
          snapshotDirs,
          cache,
        ),
      )
      .catch(() => false);
    if (unfamiliar) flagged.add(merged.keyHash);
  }
  return flagged;
};

/**
 * Copies the selected `.actual.png` files over their baselines in one commit
 * on the PR branch (Git Data API: blobs → tree → commit → ref). Files whose
 * baseline already has the same bytes are skipped, so a redelivered click is
 * a no-op. The ref update is a compare-and-swap; on a race it is retried once.
 */
export const approve = async (
  octokit: ProbotOctokit,
  req: ApproveRequest,
  deps: ApproveDeps,
): Promise<ApproveResult> =>
  withLock(`${req.owner}/${req.repo}#${req.branch}`, async () => {
    const { owner, repo, branch } = req;
    const repoRef = { owner, repo };
    const readHead = async () =>
      (await octokit.rest.git.getRef({ owner, repo, ref: `heads/${branch}` }))
        .data.object.sha;

    let headSha = await readHead();
    if (headSha !== req.expectedHeadSha) {
      return {
        commitSha: null,
        approved: [],
        skipped: [],
        unknown: [],
        ambiguous: [],
        staleHead: headSha,
      };
    }

    const selected =
      typeof req.selection === 'object' && 'names' in req.selection
        ? selectByName(deps.run, req.selection.names)
        : { ...selectEntries(deps.run, req.selection), ambiguous: [] };
    const { unknown, ambiguous } = selected;
    const skipped: Skipped[] = [];
    // the key hash is only 48 bits: never act on an entry whose hash another entry shares
    const hashCount = new Map<string, number>();
    for (const e of deps.run.entries) {
      hashCount.set(e.keyHash, (hashCount.get(e.keyHash) ?? 0) + 1);
    }
    const entries: MergedEntry[] = [];
    for (const e of selected.entries) {
      if ((hashCount.get(e.keyHash) ?? 0) > 1) {
        skipped.push({
          entry: e,
          reason:
            'its key hash is shared with another screenshot of this run, so it cannot be told apart safely',
        });
      } else {
        entries.push(e);
      }
    }
    // a path below another selected path would need a file to be a directory
    const selectedKeys = new Set(
      entries.flatMap((e) =>
        e.repoPaths.baseline ? [pathKey(e.repoPaths.baseline)] : [],
      ),
    );
    const isNested = (path: string): boolean => {
      const parts = pathKey(path).split('/');
      return parts
        .slice(1)
        .some((_, i) => selectedKeys.has(parts.slice(0, i + 1).join('/')));
    };
    const tree: { path: string; mode: '100644'; type: 'blob'; sha: string }[] =
      [];
    const approved: MergedEntry[] = [];
    const approveAll = req.selection === 'all';
    // tree lookups are shared by all baselines of this approval
    const treeCache = newTreeCache();
    const claimed = new Set<string>();
    let totalBytes = 0;

    for (const merged of entries) {
      const { entry } = merged;
      if (!needsHuman(entry.status)) {
        skipped.push({ entry: merged, reason: notApprovable(entry.status) });
        continue;
      }
      if (merged.unapprovableReason || !merged.repoPaths.baseline) {
        skipped.push({
          entry: merged,
          reason: merged.unapprovableReason ?? 'baseline path unknown',
        });
        continue;
      }
      if (approveAll && merged.collidesWith.length > 0) {
        skipped.push({
          entry: merged,
          reason:
            'several targets write this baseline; approve them one by one',
        });
        continue;
      }
      const refusal =
        checkEntryPaths(merged, req.snapshotDirs) ??
        checkEntryBinding(merged, {
          repository: `${owner}/${repo}`,
          expectedHeadSha: req.expectedHeadSha,
          runId: req.runId,
        });
      if (refusal) {
        skipped.push({ entry: merged, reason: refusal });
        continue;
      }
      if (approved.length >= APPROVAL_LIMITS.maxFiles) {
        skipped.push({
          entry: merged,
          reason: `at most ${APPROVAL_LIMITS.maxFiles} screenshots per approval; approve the rest by name`,
        });
        continue;
      }
      if (isNested(merged.repoPaths.baseline)) {
        skipped.push({
          entry: merged,
          reason:
            'its path is below the baseline of another selected screenshot (a file cannot also be a directory)',
        });
        continue;
      }
      if (claimed.has(pathKey(merged.repoPaths.baseline))) {
        skipped.push({
          entry: merged,
          reason: 'another selected screenshot writes the same baseline',
        });
        continue;
      }
      const bytes = await deps.readActual(merged);
      if (!bytes) {
        skipped.push({
          entry: merged,
          reason: 'the `.actual.png` is not in the artifact any more',
        });
        continue;
      }
      const badImage = checkImageBytes(bytes, merged.entry.hashes?.actual);
      if (badImage) {
        skipped.push({ entry: merged, reason: badImage });
        continue;
      }
      if (totalBytes + bytes.length > APPROVAL_LIMITS.maxTotalBytes) {
        skipped.push({
          entry: merged,
          reason: 'the images of this approval are too large together',
        });
        continue;
      }
      const wanted = gitBlobSha(bytes);
      const found = await inspectPath(
        octokit,
        repoRef,
        headSha,
        merged.repoPaths.baseline,
        treeCache,
      );
      if (found.state === 'blocked') {
        skipped.push({ entry: merged, reason: found.reason });
        continue;
      }
      if (
        approveAll &&
        (await isUnfamiliarLocation(
          octokit,
          repoRef,
          headSha,
          merged.repoPaths.baseline,
          found,
          req.snapshotDirs,
          treeCache,
        ))
      ) {
        skipped.push({ entry: merged, reason: UNFAMILIAR_REASON });
        continue;
      }
      const current = found.state === 'file' ? found.sha : null;
      if (current === wanted) {
        skipped.push({ entry: merged, reason: 'already approved' });
        continue;
      }
      const { data: blob } = await octokit.rest.git.createBlob({
        owner,
        repo,
        content: bytes.toString('base64'),
        encoding: 'base64',
      });
      tree.push({
        path: merged.repoPaths.baseline,
        mode: '100644',
        type: 'blob',
        sha: blob.sha,
      });
      approved.push(merged);
      claimed.add(pathKey(merged.repoPaths.baseline));
      totalBytes += bytes.length;
    }

    if (tree.length === 0) {
      return { commitSha: null, approved, skipped, unknown, ambiguous };
    }

    const message = renderCommitMessage(req.commitMessage, {
      count: approved.length,
      names: approved.map((e) => e.entry.name),
      user: req.actor.login,
      run: req.runUrl,
    });
    const author = {
      name: req.actor.login,
      email: `${req.actor.id}+${req.actor.login}@users.noreply.github.com`,
    };

    const commitOnto = async (parentSha: string) => {
      const { data: parent } = await octokit.rest.git.getCommit({
        owner,
        repo,
        commit_sha: parentSha,
      });
      const { data: newTree } = await octokit.rest.git.createTree({
        owner,
        repo,
        base_tree: parent.tree.sha,
        tree,
      });
      const { data: commit } = await octokit.rest.git.createCommit({
        owner,
        repo,
        message,
        tree: newTree.sha,
        parents: [parentSha],
        author,
      });
      await octokit.rest.git.updateRef({
        owner,
        repo,
        ref: `heads/${branch}`,
        sha: commit.sha,
        force: false,
      });
      return commit.sha;
    };

    try {
      return {
        commitSha: await commitOnto(headSha),
        approved,
        skipped,
        unknown,
        ambiguous,
      };
    } catch (error) {
      if (!isUnprocessable(error)) throw error;
      // non-fast-forward: somebody pushed in between
      headSha = await readHead();
      if (headSha !== req.expectedHeadSha) {
        return {
          commitSha: null,
          approved: [],
          skipped,
          unknown,
          ambiguous,
          staleHead: headSha,
        };
      }
      return {
        commitSha: await commitOnto(headSha),
        approved,
        skipped,
        unknown,
        ambiguous,
      };
    }
  });
