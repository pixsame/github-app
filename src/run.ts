import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProbotOctokit } from 'probot';
import {
  downloadArtifactZip,
  extractZip,
  findEntryFile,
  findManifestFiles,
  keepImagesAndManifests,
  listMatchingArtifacts,
  ArtifactTooLargeError,
  type ArtifactRef,
  type ExtractedFiles,
  type FetchLike,
} from './artifacts.js';
import type { Config } from './config.js';
import type { Env } from './env.js';
import {
  cacheDirFor,
  dirSize,
  evictToFit,
  INDEX_FILE,
  tmpDirFor,
} from './disk-cache.js';
import {
  createBusyError,
  imageUrl,
  signImageToken,
  type ImageRef,
} from './images.js';
import {
  mergeManifests,
  parseManifestJson,
  sourceLabel,
  type ManifestSource,
  type MergedEntry,
  type MergedRun,
} from './manifest.js';
import type { ImageUrls } from './report.js';

export type RunLocator = {
  installationId: number;
  owner: string;
  repo: string;
  runId: number;
  attempt: number;
  headSha: string;
  /** When set, only these artifacts of the run are used (the ones a report was made from). */
  artifactIds?: number[];
};

type CachedArtifact = {
  artifact: ArtifactRef;
  dir: string;
  files: ExtractedFiles;
};

export type LoadedRun = {
  kind: 'loaded';
  run: MergedRun;
  artifacts: CachedArtifact[];
  expiredArtifacts: ArtifactRef[];
  warnings: string[];
};

export type EmptyRun = {
  kind: 'no-artifacts' | 'no-manifest';
  expiredArtifacts: ArtifactRef[];
  warnings: string[];
};

export type LoadRunDeps = {
  fetchImpl?: FetchLike;
  /** Fail with a busy error (instead of waiting) when the download queue is full; set for image requests. */
  rejectWhenBusy?: boolean;
};

/**
 * Layout of one cached artifact (`dir`): `index-v2.json` (written by this
 * module only, after a complete extraction) next to `content/` (the extracted
 * files). A zip entry can only ever land inside `content/`, so it cannot
 * reach the index.
 */
const CONTENT_DIR = 'content';

type FileIndex = Record<string, { size: number; path: string }>;

const isInside = (dir: string, target: string): boolean => {
  const rel = path.relative(dir, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const relativeFiles = (dir: string, files: ExtractedFiles): FileIndex =>
  Object.fromEntries(
    [...files].map(([zipPath, f]) => [
      zipPath,
      { size: f.size, path: path.relative(dir, f.path) },
    ]),
  );

/**
 * Turns an index into absolute paths. Returns `null` (a cache miss) when the
 * index is malformed or any path leaves `contentDir`.
 */
const absoluteFiles = (
  contentDir: string,
  index: unknown,
): ExtractedFiles | null => {
  if (typeof index !== 'object' || index === null || Array.isArray(index)) {
    return null;
  }
  const files: ExtractedFiles = new Map();
  for (const [zipPath, f] of Object.entries(index)) {
    const value = f as { size?: unknown; path?: unknown } | null;
    if (
      typeof value !== 'object' ||
      value === null ||
      typeof value.size !== 'number' ||
      typeof value.path !== 'string' ||
      value.path.includes('\0')
    ) {
      return null;
    }
    const abs = path.resolve(contentDir, value.path);
    if (!isInside(contentDir, abs)) return null;
    files.set(zipPath, { size: value.size, path: abs });
  }
  return files;
};

const readCached = async (dir: string): Promise<ExtractedFiles | null> => {
  try {
    const index: unknown = JSON.parse(
      await readFile(path.join(dir, INDEX_FILE), 'utf8'),
    );
    return absoluteFiles(path.join(dir, CONTENT_DIR), index);
  } catch {
    return null;
  }
};

const inFlight = new Map<string, Promise<ExtractedFiles>>();

/** Artifact directories being filled right now; the sweep and the cap must not remove them. */
export const inFlightDirs = (): ReadonlySet<string> => new Set(inFlight.keys());

/**
 * Downloads the zip to `<cache>/.tmp/<id>.zip` (streamed, never held in
 * memory), extracts the wanted entries from that file into a staging
 * directory, and publishes the artifact by renames. Every file written counts
 * against `cacheMaxBytes`: older artifacts are evicted to make room, and an
 * artifact that cannot fit is refused. Whatever fails leaves no files behind.
 */
const downloadAndExtract = async (
  octokit: ProbotOctokit,
  loc: Pick<RunLocator, 'owner' | 'repo'>,
  artifactId: number,
  dir: string,
  env: Env,
  deps: LoadRunDeps,
): Promise<ExtractedFiles> => {
  await rm(dir, { recursive: true, force: true });
  const id = randomUUID();
  const tmpDir = tmpDirFor(env.cacheDir);
  await mkdir(tmpDir, { recursive: true });
  const zipPath = path.join(tmpDir, `${id}.zip`);
  const staging = path.join(dir, `staging-${id}`);
  const contentDir = path.join(dir, CONTENT_DIR);
  // this artifact's own directory is never evicted to make room for itself
  const protect = (): ReadonlySet<string> => new Set([...inFlightDirs(), dir]);
  try {
    await downloadArtifactZip(
      octokit,
      { owner: loc.owner, repo: loc.repo, artifactId },
      zipPath,
      {
        maxBytes: env.maxArtifactBytes,
        fetchImpl: deps.fetchImpl,
        // make room for the zip before its first byte is written
        beforeWrite: async (announced) => {
          if (announced) {
            await evictToFit(
              env.cacheDir,
              env.cacheMaxBytes - announced,
              protect(),
            );
          }
        },
      },
    );
    // the zip is on disk now: make sure it fits before extracting more
    if (
      (await evictToFit(env.cacheDir, env.cacheMaxBytes, protect())) >
      env.cacheMaxBytes
    ) {
      throw new ArtifactTooLargeError(env.cacheMaxBytes);
    }
    await mkdir(dir, { recursive: true });
    const extracted = await extractZip(zipPath, staging, {
      keep: keepImagesAndManifests,
      maxFileBytes: env.maxFileBytes,
      maxTotalBytes: env.maxArtifactBytes,
    });
    const index = relativeFiles(staging, extracted);
    // a reader never sees a half-extracted `content/`: it appears by rename
    await mkdir(staging, { recursive: true });
    await rename(staging, contentDir);
    const files = absoluteFiles(contentDir, index);
    if (!files) throw new Error('Extracted file escaped the cache directory');
    const indexTmp = path.join(dir, `${INDEX_FILE}.${id}.tmp`);
    await writeFile(indexTmp, JSON.stringify(index));
    await rename(indexTmp, path.join(dir, INDEX_FILE));
    // the zip goes first, then older artifacts until the new one fits
    await rm(zipPath, { force: true });
    if (
      (await evictToFit(env.cacheDir, env.cacheMaxBytes, protect())) >
      env.cacheMaxBytes
    ) {
      throw new ArtifactTooLargeError(env.cacheMaxBytes, await dirSize(dir));
    }
    return files;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(zipPath, { force: true });
  }
};

type Gate = { acquire: (rejectWhenBusy: boolean) => Promise<() => void> };

const createGate = (limit: number, maxQueue: number): Gate => {
  let active = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    const next = waiting.shift();
    // hand the slot over directly so `active` never dips below the waiters
    if (next) next();
    else active -= 1;
  };
  return {
    acquire: async (rejectWhenBusy) => {
      if (active < limit) {
        active += 1;
        return release;
      }
      if (rejectWhenBusy && waiting.length >= maxQueue) {
        throw createBusyError(5);
      }
      await new Promise<void>((resolve) => waiting.push(resolve));
      return release;
    },
  };
};

/** One gate per env, so the cap holds across all callers of the running app. */
const gates = new WeakMap<Env, Gate>();

const gateFor = (env: Env): Gate => {
  let gate = gates.get(env);
  if (!gate) {
    gate = createGate(env.maxConcurrentDownloads, env.maxDownloadQueue);
    gates.set(env, gate);
  }
  return gate;
};

/**
 * Makes an artifact's PNGs and manifests available on disk, downloading and
 * extracting it once; later calls (image requests, approvals) hit the cache,
 * and concurrent calls for the same artifact share one download.
 */
export const ensureArtifact = async (
  octokit: ProbotOctokit,
  loc: Pick<RunLocator, 'installationId' | 'owner' | 'repo' | 'runId'>,
  artifact: Pick<ArtifactRef, 'id'>,
  env: Env,
  deps: LoadRunDeps = {},
): Promise<ExtractedFiles> => {
  const dir = cacheDirFor(env.cacheDir, {
    i: loc.installationId,
    o: loc.owner,
    r: loc.repo,
    run: loc.runId,
    a: artifact.id,
  });
  const pending = inFlight.get(dir);
  if (pending) return pending;
  const work = (async () => {
    const cached = await readCached(dir);
    if (cached) return cached;
    // only cache misses take a slot: hits stay cheap whatever the downloads do
    const release = await gateFor(env).acquire(deps.rejectWhenBusy === true);
    try {
      return await downloadAndExtract(
        octokit,
        loc,
        artifact.id,
        dir,
        env,
        deps,
      );
    } finally {
      release();
    }
  })().finally(() => inFlight.delete(dir));
  inFlight.set(dir, work);
  return work;
};

/**
 * A manifest of the pre-standard format (`version: 1`, no `reportFormat`),
 * which the old `@frsource` Cypress plugin wrote, gets a sentence that says what
 * to do instead of a list of missing fields. `undefined` for anything else.
 */
export const legacyHint = (text: string): string | undefined => {
  const json: unknown = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  })();
  if (
    typeof json === 'object' &&
    json !== null &&
    !('reportFormat' in json) &&
    'version' in json &&
    typeof json.version === 'number'
  ) {
    return `it is in the format of version ${json.version}, which this app no longer reads; update the writer to \`@pixsame/cypress-plugin-visual-regression-diff\` or \`@pixsame/playwright-visual-regression-diff\`, which write \`visual-regression-manifest\`.`;
  }
  return undefined;
};

/** Lists, downloads and merges every manifest of a workflow run. */
export const loadRun = async (
  octokit: ProbotOctokit,
  loc: RunLocator,
  config: Config,
  env: Env,
  deps: LoadRunDeps = {},
): Promise<LoadedRun | EmptyRun> => {
  const warnings: string[] = [];
  const listed = await listMatchingArtifacts(
    octokit,
    loc.owner,
    loc.repo,
    loc.runId,
    config.artifacts,
  );
  const all = loc.artifactIds
    ? listed.filter((a) => loc.artifactIds?.includes(a.id))
    : listed;
  const expiredArtifacts = all.filter((a) => a.expired);
  const live = all.filter((a) => !a.expired);
  if (live.length === 0) {
    return { kind: 'no-artifacts', expiredArtifacts, warnings };
  }

  const artifacts: CachedArtifact[] = [];
  let budget = env.maxArtifactBytes;
  for (const artifact of live) {
    if (artifact.sizeInBytes > budget) {
      warnings.push(
        `Artifact \`${artifact.name}\` (${artifact.sizeInBytes} bytes) was skipped: over the download budget.`,
      );
      continue;
    }
    budget -= artifact.sizeInBytes;
    const files = await ensureArtifact(octokit, loc, artifact, env, deps);
    artifacts.push({
      artifact,
      dir: cacheDirFor(env.cacheDir, {
        i: loc.installationId,
        o: loc.owner,
        r: loc.repo,
        run: loc.runId,
        a: artifact.id,
      }),
      files,
    });
  }

  const sources: ManifestSource[] = [];
  for (const cached of artifacts) {
    for (const zipPath of findManifestFiles(
      cached.files.keys(),
      config.manifestGlob,
    )) {
      const file = cached.files.get(zipPath);
      if (!file) continue;
      const where = { artifactName: cached.artifact.name, zipPath };
      const text = await readFile(file.path, 'utf8').catch(() => '');
      try {
        sources.push({
          artifactId: cached.artifact.id,
          ...where,
          label: sourceLabel(where),
          manifest: parseManifestJson(text, sourceLabel(where)),
        });
      } catch (error) {
        warnings.push(
          `\`${sourceLabel(where)}\` could not be read: ${legacyHint(text) ?? (error as Error).message}`,
        );
      }
    }
  }
  if (sources.length === 0) {
    return { kind: 'no-manifest', expiredArtifacts, warnings };
  }

  const run = mergeManifests(sources, {
    headSha: loc.headSha,
    buildId: loc.runId,
    repositoryName: `${loc.owner}/${loc.repo}`,
    projectRootHint: config.projectRoot,
  });
  run.warnings.unshift(...warnings);
  return { kind: 'loaded', run, artifacts, expiredArtifacts, warnings };
};

type ImageKind = 'baseline' | 'actual' | 'diff';

/**
 * The zip path an image of a manifest has when it sits in the manifest's own
 * artifact: image paths are relative to the manifest file, and
 * `actions/upload-artifact` keeps the layout below the common ancestor of what
 * it uploads. `null` when the path climbs out of the zip.
 */
const siblingZipPath = (manifestZipPath: string, imagePath: string) => {
  const joined = path.posix.normalize(
    path.posix.join(path.posix.dirname(manifestZipPath), imagePath),
  );
  return joined.startsWith('../') || path.posix.isAbsolute(joined)
    ? null
    : joined;
};

/**
 * Locates one of an entry's images inside the run's artifacts. The manifest's
 * own artifact is searched first, at the path relative to the manifest; when
 * the images were uploaded apart from the manifest (another artifact, another
 * upload root) the repository path is matched against the zip paths instead.
 */
export const locateImage = (
  loaded: LoadedRun,
  entry: MergedEntry,
  kind: ImageKind,
): { artifactId: number; zipPath: string; file: string } | null => {
  const imagePath = entry.entry.images[kind].path;
  if (!imagePath) return null;
  const ordered = [
    ...loaded.artifacts.filter(
      (a) => a.artifact.id === entry.source.artifactId,
    ),
    ...loaded.artifacts.filter(
      (a) => a.artifact.id !== entry.source.artifactId,
    ),
  ];
  const sibling = siblingZipPath(entry.source.zipPath, imagePath);
  const repoPath = entry.repoPaths[kind];
  for (const cached of ordered) {
    const zipPath =
      sibling &&
      cached.artifact.id === entry.source.artifactId &&
      cached.files.has(sibling)
        ? sibling
        : repoPath
          ? findEntryFile(cached.files.keys(), repoPath)
          : null;
    const file = zipPath ? cached.files.get(zipPath) : undefined;
    if (zipPath && file) {
      return { artifactId: cached.artifact.id, zipPath, file: file.path };
    }
  }
  return null;
};

export const readActualImage = async (
  loaded: LoadedRun,
  entry: MergedEntry,
): Promise<Buffer | null> => {
  const located = locateImage(loaded, entry, 'actual');
  // the file may have been evicted since the run was loaded
  return located ? readFile(located.file).catch(() => null) : null;
};

/** Builds the `images(entry)` function the report needs. */
export const imageUrlsFor =
  (
    loaded: LoadedRun,
    loc: RunLocator,
    config: Config,
    env: Env,
    now = Date.now(),
  ) =>
  (entry: MergedEntry): ImageUrls | null => {
    if (!config.images) return null;
    const ttlSeconds =
      Math.min(config.imageTtlDays * 24, env.imageUrlTtlHours) * 3600;
    const urls: ImageUrls = {};
    for (const kind of ['baseline', 'actual', 'diff'] as const) {
      const located = locateImage(loaded, entry, kind);
      if (!located) continue;
      const ref: Omit<ImageRef, 'e'> = {
        i: loc.installationId,
        o: loc.owner,
        r: loc.repo,
        run: loc.runId,
        a: located.artifactId,
        p: located.zipPath,
      };
      urls[kind] = imageUrl(
        env.publicUrl,
        signImageToken(ref, ttlSeconds, env.imageUrlSecret, now),
      );
    }
    return Object.keys(urls).length ? urls : null;
  };

/**
 * Resolves an image link to a file: from the cache, re-downloading the
 * artifact when the cache was swept, `expired` once GitHub dropped it.
 */
export const resolveImage = async (
  octokit: ProbotOctokit,
  ref: ImageRef,
  env: Env,
  deps: LoadRunDeps = {},
): Promise<{ file: string } | { expired: true } | null> => {
  const loc = {
    installationId: ref.i,
    owner: ref.o,
    repo: ref.r,
    runId: ref.run,
  };
  const fromFiles = (files: ExtractedFiles) => {
    const file = files.get(ref.p);
    return file ? { file: file.path } : null;
  };
  try {
    return fromFiles(
      await ensureArtifact(octokit, loc, { id: ref.a }, env, {
        ...deps,
        rejectWhenBusy: true,
      }),
    );
  } catch (error) {
    const status = (error as { status?: number }).status;
    // 410 Gone: expired artifact; 404: deleted
    if (status === 410 || status === 404) return { expired: true };
    throw error;
  }
};
