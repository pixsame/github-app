import picomatch from 'picomatch';
import type { ProbotOctokit } from 'probot';
import * as yauzl from 'yauzl';

export type ArtifactRef = {
  id: number;
  name: string;
  sizeInBytes: number;
  expired: boolean;
  expiresAt: string | null;
};

export class ArtifactTooLargeError extends Error {
  constructor(
    public readonly limit: number,
    public readonly actual?: number,
  ) {
    super(
      `Artifact exceeds the ${limit} byte limit${actual ? ` (${actual} bytes)` : ''}`,
    );
    this.name = 'ArtifactTooLargeError';
  }
}

export const listMatchingArtifacts = async (
  octokit: ProbotOctokit,
  owner: string,
  repo: string,
  runId: number,
  nameGlobs: string[],
): Promise<ArtifactRef[]> => {
  const all = await octokit.paginate(
    octokit.rest.actions.listWorkflowRunArtifacts,
    { owner, repo, run_id: runId, per_page: 100 },
  );
  const isMatch = picomatch(nameGlobs, { dot: true });
  return all
    .filter((artifact) => isMatch(artifact.name))
    .map((artifact) => ({
      id: artifact.id,
      name: artifact.name,
      sizeInBytes: artifact.size_in_bytes,
      expired: artifact.expired,
      expiresAt: artifact.expires_at ?? null,
    }));
};

export type FetchLike = (
  url: string,
  init?: { redirect?: 'manual' },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}>;

/**
 * The artifact download URL comes from GitHub's redirect; still, only fetch
 * `https` URLs that name a host (no credentials, no IP literal, no `localhost`
 * or single-label name), so a surprising redirect cannot reach the internal network.
 */
export const assertSafeDownloadUrl = (location: string): void => {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    throw new Error('Artifact download URL is not a valid URL');
  }
  const host = url.hostname.toLowerCase();
  const isIpLiteral = host.startsWith('[') || /^[\d.]+$/.test(host);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    isIpLiteral ||
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    throw new Error('Artifact download URL is not an allowed https URL');
  }
};

/** Redirect hops followed after the first one GitHub gives us. */
export const MAX_DOWNLOAD_REDIRECTS = 3;

/**
 * Fetches `firstUrl` and follows redirects by hand, so that every hop (not just
 * the first) passes {@link assertSafeDownloadUrl}, up to a hop limit.
 */
export const fetchFollowingRedirects = async (
  firstUrl: string,
  fetchImpl: FetchLike,
): Promise<Awaited<ReturnType<FetchLike>>> => {
  let url = firstUrl;
  for (let hop = 0; ; hop++) {
    assertSafeDownloadUrl(url);
    const response = await fetchImpl(url, { redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    if (hop >= MAX_DOWNLOAD_REDIRECTS) {
      throw new Error('Artifact download was redirected too many times');
    }
    try {
      url = new URL(location, url).toString();
    } catch {
      throw new Error('Artifact download URL is not a valid URL');
    }
  }
};

/**
 * Downloads an artifact zip into memory. GitHub answers the download endpoint
 * with a redirect to a pre-signed URL; following it manually lets the size cap
 * kick in on the announced length and on the bytes actually received, so at
 * most `maxBytes` are ever buffered. Nothing is written to disk.
 */
export const downloadArtifactZip = async (
  octokit: ProbotOctokit,
  {
    owner,
    repo,
    artifactId,
  }: { owner: string; repo: string; artifactId: number },
  { maxBytes, fetchImpl = fetch }: { maxBytes: number; fetchImpl?: FetchLike },
): Promise<Buffer> => {
  const response = await octokit.rest.actions.downloadArtifact({
    owner,
    repo,
    artifact_id: artifactId,
    archive_format: 'zip',
    request: { redirect: 'manual', parseSuccessResponseBody: false },
  });
  const location = (response.headers as Record<string, string | undefined>)
    .location;
  if (!location) {
    throw new Error(
      `Artifact ${artifactId}: expected a redirect, got HTTP ${response.status}`,
    );
  }
  const download = await fetchFollowingRedirects(location, fetchImpl);
  if (!download.ok || !download.body) {
    throw new Error(
      `Artifact ${artifactId}: download failed with HTTP ${download.status}`,
    );
  }
  const announced = Number(download.headers.get('content-length'));
  if (Number.isFinite(announced) && announced > maxBytes) {
    await download.body.cancel().catch(() => undefined);
    throw new ArtifactTooLargeError(maxBytes, announced);
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  const reader = download.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ArtifactTooLargeError(maxBytes);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, bytes);
};

/** Caps against zip bombs: number of entries read and kept bytes for one archive. */
export const DEFAULT_MAX_ENTRIES = 10_000;
export const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 ** 2;

/**
 * Zip entry path → file content. The names are only ever map keys: they are
 * never joined into a filesystem path, so `..`, absolute or backslash names
 * cannot reach anything.
 */
export type ExtractedFiles = Map<string, Buffer>;

/** Total bytes held by the files of one artifact. */
export const extractedBytes = (files: ExtractedFiles): number => {
  let total = 0;
  for (const content of files.values()) total += content.length;
  return total;
};

const readEntry = async (
  zipfile: yauzl.ZipFile,
  entry: yauzl.Entry,
): Promise<Buffer> => {
  const stream = await zipfile.openReadStreamPromise(entry);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

/**
 * Reads the wanted entries of an in-memory zip, one at a time. Entries that
 * yauzl flags as unsafe (absolute, `..`, backslashes) are skipped, directories
 * and unwanted entries are never decompressed. yauzl checks the real size
 * against the header while inflating, so a lying header errors out.
 */
export const extractZip = async (
  zip: Buffer,
  {
    keep,
    maxFileBytes,
    maxEntries = DEFAULT_MAX_ENTRIES,
    maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  }: {
    keep: (zipEntryPath: string) => boolean;
    maxFileBytes: number;
    maxEntries?: number;
    maxTotalBytes?: number;
  },
): Promise<ExtractedFiles> => {
  const zipfile = await yauzl.fromBufferPromise(zip, {
    lazyEntries: true,
    autoClose: true,
  });
  const files: ExtractedFiles = new Map();
  let total = 0;

  await new Promise<void>((resolve, reject) => {
    zipfile.on('error', reject);
    zipfile.on('end', resolve);
    zipfile.on('entry', (entry: yauzl.Entry) => {
      void (async () => {
        try {
          if (zipfile.entryCount > maxEntries) {
            throw new ArtifactTooLargeError(maxEntries, zipfile.entryCount);
          }
          const name = entry.fileName;
          const wanted =
            !name.endsWith('/') &&
            yauzl.validateFileName(name) === null &&
            keep(name) &&
            entry.uncompressedSize <= maxFileBytes;
          if (wanted) {
            total += entry.uncompressedSize;
            if (total > maxTotalBytes) {
              throw new ArtifactTooLargeError(maxTotalBytes, total);
            }
            files.set(name, await readEntry(zipfile, entry));
          }
          zipfile.readEntry();
        } catch (error) {
          zipfile.close();
          reject(error);
        }
      })();
    });
    zipfile.readEntry();
  });

  return files;
};

/**
 * Finds the zip entry holding a project-relative manifest path.
 * `actions/upload-artifact` strips the common ancestor of its `path` globs, and
 * a monorepo may upload from the repository root, so the zip path can be a
 * shorter or a longer variant of the manifest path. The candidate sharing the
 * longest segment-aligned suffix wins; a tie means the path is ambiguous.
 */
export const findEntryFile = (
  zipPaths: Iterable<string>,
  projectRelativePath: string,
): string | null => {
  const wanted = projectRelativePath.replace(/^\.?\/+/, '');
  let best: { zipPath: string; score: number } | null = null;
  let tie = false;
  for (const zipPath of zipPaths) {
    let score: number;
    if (zipPath === wanted) score = Number.MAX_SAFE_INTEGER;
    else if (zipPath.endsWith(`/${wanted}`)) score = wanted.length;
    else if (wanted.endsWith(`/${zipPath}`)) score = zipPath.length;
    else continue;
    if (!best || score > best.score) {
      best = { zipPath, score };
      tie = false;
    } else if (score === best.score) {
      tie = true;
    }
  }
  return best && !tie ? best.zipPath : null;
};

export const findManifestFiles = (
  zipPaths: Iterable<string>,
  manifestGlob: string,
): string[] => {
  const isMatch = picomatch(manifestGlob, { dot: true });
  return [...zipPaths].filter((p) => isMatch(p)).sort();
};

/** What we keep from an artifact: the PNGs and the JSON manifests. */
export const keepImagesAndManifests = (zipEntryPath: string) =>
  /\.(png|json)$/i.test(zipEntryPath);
