import { lstat, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * The artifact cache on disk, behind a small boundary: where an artifact lives
 * (`cacheDirFor`), what the cache holds (`cacheUsage`), and how it is kept
 * small (`sweepCache`, `evictToFit`, `cleanupPartial`). `run.ts` fills it; a
 * different store (S3/R2) would replace this module and the download step.
 *
 * Layout under the cache root:
 *
 *   <root>/<installation>/<owner>/<repo>/<run>/<artifact>/   one artifact
 *   <root>/.tmp/<uuid>.zip                                   a download in progress
 */
const segment = (value: string | number) => encodeURIComponent(String(value));

/** Where downloads in progress live; counted against the cap, never evicted by the sweep. */
export const TMP_DIR_NAME = '.tmp';

/** The file in an artifact directory that marks a complete extraction. */
export const INDEX_FILE = 'index-v2.json';

export const tmpDirFor = (root: string) => path.join(root, TMP_DIR_NAME);

/** `<root>/<installation>/<owner>/<repo>/<run>/<artifact>` */
export const cacheDirFor = (
  root: string,
  ref: { i: number; o: string; r: string; run: number; a: number },
) =>
  path.join(
    root,
    segment(ref.i),
    segment(ref.o),
    segment(ref.r),
    segment(ref.run),
    segment(ref.a),
  );

const ARTIFACT_DEPTH = 5;

const listArtifactDirs = async (
  dir: string,
  depth: number,
): Promise<string[]> => {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const name of names) {
    if (depth === ARTIFACT_DEPTH && name === TMP_DIR_NAME) continue;
    const full = path.join(dir, name);
    let info;
    try {
      // lstat: a symlink is never followed out of the cache
      info = await lstat(full);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    if (depth === 1) dirs.push(full);
    else dirs.push(...(await listArtifactDirs(full, depth - 1)));
  }
  return dirs;
};

/** Bytes below `dir`; vanishing entries (a concurrent removal) count as 0. */
export const dirSize = async (dir: string): Promise<number> => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else total += (await lstat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
};

type Usage = {
  artifacts: { dir: string; mtimeMs: number; size: number }[];
  /** Bytes of downloads in progress (not evictable). */
  tmpBytes: number;
  totalBytes: number;
};

/** Everything the cache holds, oldest artifact first. */
export const cacheUsage = async (root: string): Promise<Usage> => {
  const dirs = await listArtifactDirs(root, ARTIFACT_DEPTH);
  const artifacts = (
    await Promise.all(
      dirs.map(async (dir) => {
        const info = await stat(dir).catch(() => null);
        return info
          ? { dir, mtimeMs: info.mtimeMs, size: await dirSize(dir) }
          : null;
      }),
    )
  ).filter((a): a is NonNullable<typeof a> => a !== null);
  artifacts.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const tmpBytes = await dirSize(tmpDirFor(root));
  const totalBytes = artifacts.reduce((sum, a) => sum + a.size, tmpBytes);
  return { artifacts, tmpBytes, totalBytes };
};

/**
 * Removes artifact directories older than `ttlMs` and, if the cache is still
 * above `maxBytes`, the oldest remaining ones until it fits. Directories in
 * `protect` (downloads in progress) are left alone.
 */
export const sweepCache = async (
  root: string,
  {
    ttlMs,
    maxBytes,
    now = Date.now(),
    protect = () => new Set<string>(),
  }: {
    ttlMs: number;
    maxBytes: number;
    now?: number;
    protect?: () => ReadonlySet<string>;
  },
): Promise<{ removed: number }> => {
  const usage = await cacheUsage(root);
  let total = usage.totalBytes;
  let removed = 0;
  for (const d of usage.artifacts) {
    if (protect().has(d.dir)) continue;
    const expired = now - d.mtimeMs > ttlMs;
    if (!expired && total <= maxBytes) continue;
    await rm(d.dir, { recursive: true, force: true });
    total -= d.size;
    removed += 1;
  }
  return { removed };
};

/**
 * Removes the oldest artifacts (never `protect`ed ones) until the cache,
 * including downloads in progress, holds at most `maxBytes`. Returns the bytes
 * still held, which is above `maxBytes` only when what is left cannot go.
 */
export const evictToFit = async (
  root: string,
  maxBytes: number,
  protect: ReadonlySet<string>,
): Promise<number> => {
  const usage = await cacheUsage(root);
  let total = usage.totalBytes;
  for (const d of usage.artifacts) {
    if (total <= maxBytes) break;
    if (protect.has(d.dir)) continue;
    await rm(d.dir, { recursive: true, force: true });
    total -= d.size;
  }
  return total;
};

/**
 * Startup hygiene: nothing is in flight yet, so every download in progress
 * (`.tmp`), every artifact directory without a finished index and every
 * stray `*.zip` next to an artifact (an older layout) is a leftover of a
 * crash and goes.
 */
export const cleanupPartial = async (root: string): Promise<number> => {
  let removed = 0;
  await rm(tmpDirFor(root), { recursive: true, force: true });
  for (const dir of await listArtifactDirs(root, ARTIFACT_DEPTH)) {
    const complete = await lstat(path.join(dir, INDEX_FILE))
      .then((info) => info.isFile())
      .catch(() => false);
    if (!complete) {
      await rm(dir, { recursive: true, force: true });
      removed += 1;
    }
  }
  for (const runDir of await listArtifactDirs(root, ARTIFACT_DEPTH - 1)) {
    for (const entry of await readdir(runDir).catch(() => [] as string[])) {
      if (entry.endsWith('.zip')) {
        await rm(path.join(runDir, entry), { force: true });
        removed += 1;
      }
    }
  }
  return removed;
};
