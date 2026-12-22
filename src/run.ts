import path from 'node:path';
import type { ProbotOctokit } from 'probot';
import { createArtifactCache, type ArtifactCache } from './artifact-cache.js';
import {
  ArtifactTooLargeError,
  downloadArtifactZip,
  extractZip,
  findEntryFile,
  findManifestFiles,
  keepImagesAndManifests,
  listMatchingArtifacts,
  type ArtifactRef,
  type ExtractedFiles,
  type FetchLike,
} from './artifacts.js';
import type { Config } from './config.js';
import type { Env } from './env.js';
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
 * Downloads an artifact into memory and keeps the wanted entries (PNGs and
 * JSON). The zip buffer is dropped as soon as the entries are copied out.
 */
const downloadAndExtract = async (
  octokit: ProbotOctokit,
  loc: Pick<RunLocator, 'owner' | 'repo'>,
  artifactId: number,
  env: Env,
  deps: LoadRunDeps,
): Promise<ExtractedFiles> => {
  const zip = await downloadArtifactZip(
    octokit,
    { owner: loc.owner, repo: loc.repo, artifactId },
    { maxBytes: env.maxArtifactBytes, fetchImpl: deps.fetchImpl },
  );
  return extractZip(zip, {
    keep: keepImagesAndManifests,
    maxFileBytes: env.maxFileBytes,
    maxTotalBytes: env.maxArtifactBytes,
  });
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

type RunState = {
  gate: Gate;
  cache: ArtifactCache;
  inFlight: Map<string, Promise<ExtractedFiles>>;
};

/** One state per env, so the caps and the cache hold across all callers of the running app. */
const states = new WeakMap<Env, RunState>();

const stateFor = (env: Env): RunState => {
  let state = states.get(env);
  if (!state) {
    state = {
      gate: createGate(env.maxConcurrentDownloads, env.maxDownloadQueue),
      cache: createArtifactCache({
        maxBytes: env.cacheMaxBytes,
        ttlMs: env.cacheTtlHours * 3600_000,
      }),
      inFlight: new Map(),
    };
    states.set(env, state);
  }
  return state;
};

/** The cache key; a JSON array keeps owner and repo names from running into each other. */
const artifactKey = (
  loc: Pick<RunLocator, 'installationId' | 'owner' | 'repo' | 'runId'>,
  artifactId: number,
): string =>
  JSON.stringify([
    loc.installationId,
    loc.owner,
    loc.repo,
    loc.runId,
    artifactId,
  ]);

/**
 * Makes an artifact's PNGs and manifests available in memory, downloading and
 * extracting it once; later calls (image requests, approvals) hit the memory
 * cache while the entry lives, and concurrent calls for the same artifact
 * share one download. A miss (never cached, evicted, expired, or the process
 * restarted) downloads again from GitHub, through the same concurrency cap and
 * queue, so the cache is an accelerator only and correctness never depends on it.
 */
export const ensureArtifact = async (
  octokit: ProbotOctokit,
  loc: Pick<RunLocator, 'installationId' | 'owner' | 'repo' | 'runId'>,
  artifact: Pick<ArtifactRef, 'id'>,
  env: Env,
  deps: LoadRunDeps = {},
): Promise<ExtractedFiles> => {
  const { gate, cache, inFlight } = stateFor(env);
  const key = artifactKey(loc, artifact.id);
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const work = (async () => {
    // only cache misses take a slot: hits stay cheap whatever the downloads do
    const release = await gate.acquire(deps.rejectWhenBusy === true);
    try {
      const files = await downloadAndExtract(
        octokit,
        loc,
        artifact.id,
        env,
        deps,
      );
      cache.set(key, files);
      return files;
    } finally {
      release();
    }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
};

/** The cache of a running app, for tests and monitoring. */
export const artifactCacheFor = (env: Env): ArtifactCache =>
  stateFor(env).cache;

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
        `Artifact \`${artifact.name}\` (${artifact.sizeInBytes} bytes) was skipped: over the in-memory limit for one run (${env.maxArtifactBytes} bytes, \`MAX_ARTIFACT_BYTES\`).`,
      );
      continue;
    }
    budget -= artifact.sizeInBytes;
    let files: ExtractedFiles;
    try {
      files = await ensureArtifact(octokit, loc, artifact, env, deps);
    } catch (error) {
      // the announced size lied or the kept files are too many: nothing was kept, say so
      if (!(error instanceof ArtifactTooLargeError)) throw error;
      warnings.push(
        `Artifact \`${artifact.name}\` was skipped: it is larger than the in-memory limit (${error.message}).`,
      );
      continue;
    }
    artifacts.push({
      artifact,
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
      const text = file.toString('utf8');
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
): { artifactId: number; zipPath: string; data: Buffer } | null => {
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
      return { artifactId: cached.artifact.id, zipPath, data: file };
    }
  }
  return null;
};

export const readActualImage = async (
  loaded: LoadedRun,
  entry: MergedEntry,
): Promise<Buffer | null> => {
  const located = locateImage(loaded, entry, 'actual');
  return located ? located.data : null;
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
 * Resolves an image link to its bytes: from the memory cache, re-downloading
 * the artifact on a miss (evicted, past the TTL, or after a restart),
 * `expired` once GitHub dropped it.
 */
export const resolveImage = async (
  octokit: ProbotOctokit,
  ref: ImageRef,
  env: Env,
  deps: LoadRunDeps = {},
): Promise<{ data: Buffer } | { expired: true } | null> => {
  const loc = {
    installationId: ref.i,
    owner: ref.o,
    repo: ref.r,
    runId: ref.run,
  };
  const fromFiles = (files: ExtractedFiles) => {
    const data = files.get(ref.p);
    return data ? { data } : null;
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
    // too big to hold in memory: it was never kept, so the image is not there
    if (error instanceof ArtifactTooLargeError) return null;
    throw error;
  }
};
