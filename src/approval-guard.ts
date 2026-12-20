import { createHash } from 'node:crypto';
import type { MergedEntry } from './manifest.js';

/**
 * Everything in a manifest comes from a workflow artifact, which any
 * contributor who can change a workflow (or open a fork PR) controls. These
 * checks decide what an approval is allowed to write; they run in addition to
 * the repository-relative path normalisation of `@pixsame/manifest`.
 *
 * Allowed baseline path rule:
 *  - relative, `/`-separated, no empty, `.` or `..` segments (in the manifest's
 *    project-relative path too, so it cannot leave its project directory),
 *    no backslashes, drive letters, NUL or other control characters;
 *  - no segment starting with `.` (`.git`, `.github`, `.husky`, dotfiles in
 *    any case), none ending in `.` or a space (Windows/NTFS aliasing), none
 *    that looks like an 8.3 alias of `.git` (`git~1`), and no `node_modules`;
 *  - the file name ends in `.png` (case-insensitive);
 *  - at most {@link MAX_PATH_LENGTH} characters and {@link MAX_PATH_DEPTH} segments.
 */
export const MAX_PATH_LENGTH = 1024;
export const MAX_PATH_DEPTH = 24;
export const MAX_SEGMENT_LENGTH = 255;

/** Limits of one approval commit. */
export const APPROVAL_LIMITS = {
  maxFiles: 200,
  maxFileBytes: 25 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
} as const;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

// eslint-disable-next-line no-control-regex
const CONTROL_OR_SEPARATOR = /[\u0000-\u001f\u007f\u2028\u2029]/;

/** Why `path` may not be written as a baseline, or `null` when it may. */
export const checkBaselinePath = (path: string | null): string | null => {
  if (!path) return 'baseline path is empty';
  if (path.length > MAX_PATH_LENGTH) return 'baseline path is too long';
  if (CONTROL_CHARS.test(path)) {
    return 'baseline path contains control characters';
  }
  if (path.includes('\\')) return 'baseline path contains a backslash';
  if (path.startsWith('/') || /^[a-zA-Z]:/.test(path)) {
    return 'baseline path is absolute';
  }
  const segments = path.split('/');
  if (segments.length > MAX_PATH_DEPTH) return 'baseline path is too deep';
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return 'baseline path has empty, `.` or `..` segments';
    }
    if (segment.length > MAX_SEGMENT_LENGTH) {
      return 'baseline path has an over-long segment';
    }
    if (segment.startsWith('.')) {
      return 'baseline path is inside a dot-directory or is a dotfile';
    }
    if (/[. ]$/.test(segment) || /^git~\d+$/i.test(segment)) {
      return 'baseline path has an ambiguous segment';
    }
    if (segment.toLowerCase() === 'node_modules') {
      return 'baseline path is inside node_modules';
    }
  }
  if (!/\.png$/i.test(path)) return 'baseline path is not a .png file';
  return null;
};

/**
 * Checks both forms of the path: the project-relative one from the manifest
 * (must not climb with `..`, so the file stays inside the project directory)
 * and the repository-relative one derived from it.
 */
export const checkEntryPaths = (merged: MergedEntry): string | null =>
  checkBaselinePath(merged.entry.images.baseline.path) ??
  checkBaselinePath(merged.repoPaths.baseline);

/** Why the manifest is not bound to this run, or `null`. Only checked when the manifest says so. */
export const checkEntryBinding = (
  merged: MergedEntry,
  expected: {
    repository: string;
    expectedHeadSha: string;
    runId?: number;
  },
): string | null => {
  const ci = merged.source.manifest.ci;
  if (!ci) return null;
  if (ci.repository && ci.repository !== expected.repository) {
    return `the manifest belongs to ${ci.repository}, not ${expected.repository}`;
  }
  if (
    expected.runId !== undefined &&
    ci.runId &&
    String(ci.runId) !== String(expected.runId)
  ) {
    return `the manifest belongs to run ${ci.runId}, not ${expected.runId}`;
  }
  const sha = ci.pullRequest?.headSha;
  if (sha && sha !== expected.expectedHeadSha) {
    return `the manifest was written for commit ${sha.slice(0, 7)}, not ${expected.expectedHeadSha.slice(0, 7)}`;
  }
  return null;
};

/** Why `bytes` may not be committed as a baseline, or `null`. */
export const checkImageBytes = (
  bytes: Buffer,
  expectedSha256?: string,
): string | null => {
  if (bytes.length > APPROVAL_LIMITS.maxFileBytes) {
    return 'the image is too large';
  }
  if (
    bytes.length < PNG_SIGNATURE.length ||
    !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    return 'the image is not a PNG file';
  }
  if (expectedSha256) {
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== expectedSha256.toLowerCase()) {
      return 'the image does not match the hash in the manifest';
    }
  }
  return null;
};

/** Keeps a manifest-controlled string on one line so it cannot add commit trailers or fake lines. */
export const oneLine = (value: string, max = 100): string => {
  const flat = [...value]
    .map((c) => (CONTROL_OR_SEPARATOR.test(c) ? ' ' : c))
    .join('')
    .replace(/ +/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
