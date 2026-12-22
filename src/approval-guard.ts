import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import type { ManifestCi } from 'visual-regression-manifest';
import type { MergedEntry } from './manifest.js';

/**
 * Everything in a manifest comes from a workflow artifact, which any
 * contributor who can change a workflow (or open a fork PR) controls. These
 * checks decide what an approval is allowed to write; they run in addition to
 * the repository-relative path normalisation of `visual-regression-manifest`.
 *
 * Allowed baseline path rule:
 *  - relative, `/`-separated, no empty, `.` or `..` segments (the manifest's
 *    own path may start with `../`; the repository-relative path derived from
 *    it may not contain any, see {@link checkManifestPath}), no backslashes, drive letters, NUL or other control characters;
 *  - no segment starting with `.` (`.git`, `.github`, `.husky`, dotfiles in
 *    any case), none ending in `.` or a space (Windows/NTFS aliasing), none
 *    that looks like an 8.3 alias of `.git` (`git~1`), and no `node_modules`;
 *  - no segment whose base name (before the first `.`, ignoring trailing
 *    spaces) is a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`,
 *    `COM0`-`COM9`, `LPT0`-`LPT9`, `CONIN$`, `CONOUT$`, also with the
 *    superscript digits), in any case: `con.png` is the console on Windows;
 *  - no `:` (NTFS alternate data streams) and none of `<>"|?*`;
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

const WINDOWS_RESERVED_NAME =
  /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;

const WINDOWS_FORBIDDEN_CHARS = /[<>"|?*]/;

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
  if (path.includes(':')) {
    return 'baseline path contains `:` (NTFS alternate data stream)';
  }
  if (WINDOWS_FORBIDDEN_CHARS.test(path)) {
    return 'baseline path contains a character that is not allowed on Windows (`<>"|?*`)';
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
    if (WINDOWS_RESERVED_NAME.test((segment.split('.')[0] ?? '').trimEnd())) {
      return 'baseline path has a Windows reserved device name (`CON`, `NUL`, `COM1`, ...)';
    }
    if (segment.toLowerCase() === 'node_modules') {
      return 'baseline path is inside node_modules';
    }
  }
  if (!/\.png$/i.test(path)) return 'baseline path is not a .png file';
  return null;
};

/**
 * Why a baseline path as the manifest states it may not be used, or `null`.
 * The manifest holds paths relative to its own file, so a leading run of `./`
 * and `../` segments is normal (`../tests/home.png`); after it every segment
 * must be a plain name. Where the path ends up is {@link checkBaselinePath}'s
 * business, on the repository-relative form.
 */
export const checkManifestPath = (path: string | null): string | null => {
  if (!path) return 'baseline path is empty';
  if (CONTROL_CHARS.test(path)) {
    return 'baseline path contains control characters';
  }
  if (path.includes('\\')) return 'baseline path contains a backslash';
  if (path.startsWith('/') || /^[a-zA-Z]:/.test(path)) {
    return 'baseline path is absolute';
  }
  const segments = path.split('/');
  while (segments[0] === '.' || segments[0] === '..') segments.shift();
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return 'baseline path has empty, `.` or `..` segments';
  }
  return null;
};

/**
 * Checks both forms of the path: the one in the manifest (relative to the
 * manifest file, see {@link checkManifestPath}) and the repository-relative
 * one derived from it, which is where the file would be written and gets the
 * full rule set.
 */
export const checkEntryPaths = (
  merged: MergedEntry,
  snapshotDirs: readonly string[] = [],
): string | null =>
  checkManifestPath(merged.entry.images.baseline.path) ??
  checkBaselinePath(merged.repoPaths.baseline) ??
  checkSnapshotDirs(merged.repoPaths.baseline, snapshotDirs);

/** Repository-relative directory without leading `./` or surrounding slashes. */
export const normalizeDir = (dir: string): string =>
  dir.replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');

/**
 * With `snapshotDirs` configured, a baseline must live below one of them
 * (segment-aligned, case-sensitive prefix). No directories = no restriction.
 */
export const checkSnapshotDirs = (
  path: string | null,
  snapshotDirs: readonly string[],
): string | null => {
  if (snapshotDirs.length === 0 || !path) return null;
  const inside = snapshotDirs.some((dir) => {
    const prefix = normalizeDir(dir);
    return prefix === '' || path.startsWith(`${prefix}/`);
  });
  return inside
    ? null
    : 'the baseline path is outside the configured `snapshotDirs`';
};

/** `owner/repo` of a git remote URL (`https://host/owner/repo(.git)`, `git@host:owner/repo.git`), or `null`. */
const repositoryOfUrl = (url: string): string | null => {
  const match = /[/:]([^/:\s]+\/[^/:\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match?.[1] ?? null;
};

/** The repository a manifest names (`ci.repositoryName`, else the path of `ci.repositoryUrl`), or `null`. */
const manifestRepository = (ci: ManifestCi): string | null =>
  ci.repositoryName ||
  (ci.repositoryUrl ? repositoryOfUrl(ci.repositoryUrl) : null);

/**
 * What the manifest's `ci` block does not say, of the three things that bind
 * a manifest to a run: its repository, its run id and the pull request head
 * commit. Empty when the manifest says all three.
 */
export const unboundFields = (merged: MergedEntry): string[] => {
  const ci = merged.source.manifest.ci;
  if (!ci) return ['ci'];
  return [
    manifestRepository(ci) ? null : 'ci.repositoryName',
    ci.buildId ? null : 'ci.buildId',
    ci.pullRequest?.headSha ? null : 'ci.pullRequest.headSha',
  ].filter((f): f is string => f !== null);
};

/**
 * Why the manifest is not bound to this run, or `null`. The `ci` block is
 * written by whoever produced the artifact, so this is a consistency check
 * against mix-ups, not a security control; a field the manifest does not say
 * is skipped (the report notes it, see {@link unboundFields}). What actually
 * ties an approval to a run is the run check.
 */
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
  const repository = manifestRepository(ci);
  if (
    repository &&
    repository.toLowerCase() !== expected.repository.toLowerCase()
  ) {
    return `the manifest belongs to ${oneLine(repository, 100)}, not ${expected.repository}`;
  }
  if (
    expected.runId !== undefined &&
    ci.buildId &&
    String(ci.buildId) !== String(expected.runId)
  ) {
    return `the manifest belongs to run ${oneLine(String(ci.buildId), 40)}, not ${expected.runId}`;
  }
  const sha = ci.pullRequest?.headSha;
  if (sha && sha !== expected.expectedHeadSha) {
    return `the manifest was written for commit ${oneLine(sha, 40).slice(0, 7)}, not ${expected.expectedHeadSha.slice(0, 7)}`;
  }
  return null;
};

/** Largest width or height accepted for a baseline. */
export const MAX_PNG_DIMENSION = 32_768;

const NOT_A_PNG = 'the image is not a PNG file';

/**
 * Decodes just enough of the PNG to tell a real image from a file with a PNG
 * signature: the first chunk must be a well-formed `IHDR` (length 13, valid
 * CRC) with sane dimensions, and the file must end with a well-formed `IEND`.
 * Pixel data is not decoded.
 */
export const checkPngStructure = (bytes: Buffer): string | null => {
  const IHDR_END = PNG_SIGNATURE.length + 8 + 13 + 4;
  if (
    bytes.length < IHDR_END + 12 ||
    !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    return NOT_A_PNG;
  }
  const at = PNG_SIGNATURE.length;
  if (
    bytes.readUInt32BE(at) !== 13 ||
    bytes.toString('latin1', at + 4, at + 8) !== 'IHDR' ||
    crc32(bytes.subarray(at + 4, at + 8 + 13)) !== bytes.readUInt32BE(at + 21)
  ) {
    return 'the image has no valid PNG header';
  }
  const width = bytes.readUInt32BE(at + 8);
  const height = bytes.readUInt32BE(at + 12);
  if (
    width < 1 ||
    height < 1 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION
  ) {
    return `the image has an unreasonable size (${width}x${height})`;
  }
  const end = bytes.subarray(bytes.length - 12);
  if (
    end.readUInt32BE(0) !== 0 ||
    end.toString('latin1', 4, 8) !== 'IEND' ||
    crc32(end.subarray(4, 8)) !== end.readUInt32BE(8)
  ) {
    return 'the image is truncated (no PNG end marker)';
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
  const broken = checkPngStructure(bytes);
  if (broken) return broken;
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
