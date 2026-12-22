export type Env = {
  appId?: string;
  privateKey?: string;
  webhookSecret: string;
  /** Signs the expiring `/img/<token>` links. */
  imageUrlSecret: string;
  /** Public origin of this server, used to build image links. */
  publicUrl: string;
  port: number;
  host: string;
  /** How long an artifact stays in the in-memory cache; 0 keeps nothing. */
  cacheTtlHours: number;
  /** Bytes the in-memory cache may hold (least recently used go first); 0 keeps nothing. */
  cacheMaxBytes: number;
  imageUrlTtlHours: number;
  /** Cap for one artifact download (held in memory) and for all artifacts of one run. */
  maxArtifactBytes: number;
  /** Cap for a single file inside an artifact. */
  maxFileBytes: number;
  /** Image link requests per client and minute (token bucket refill rate); 0 disables the limit. */
  imageRateLimitPerMinute: number;
  /** Bucket size: how many image requests a client may make at once. */
  imageRateLimitBurst: number;
  /** Lower-case name of a request header holding the client address (e.g. `x-forwarded-for`); unset: the socket address is used. */
  trustProxyHeader?: string;
  /** Artifact downloads and extractions running at the same time. */
  maxConcurrentDownloads: number;
  /** Image requests waiting for a download slot before the server answers 503. */
  maxDownloadQueue: number;
  webhookProxyUrl?: string;
  logLevel?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  logFormat?: 'json' | 'pretty';
  /** Commit this build was deployed from (`DEPLOYED_COMMIT`, set by the image build); shown in `/healthz` and report footers. */
  deployedCommit?: string;
};

const MiB = 1024 ** 2;

const num = (value: string | undefined, fallback: number) => {
  const parsed = value === undefined || value === '' ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/** Accepts the PEM verbatim or base64-encoded on a single line (handy for env files). */
export const decodePrivateKey = (value: string | undefined) => {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.includes('-----BEGIN')) return trimmed.replace(/\\n/g, '\n');
  return Buffer.from(trimmed, 'base64').toString('utf8');
};

export const readEnv = (env: NodeJS.ProcessEnv = process.env): Env => {
  const port = num(env.PORT, 3100);
  const webhookSecret = env.WEBHOOK_SECRET || 'development';
  const imageUrlTtlHours = num(env.IMAGE_URL_TTL_HOURS, 24 * 14);
  return {
    appId: env.APP_ID || undefined,
    privateKey: decodePrivateKey(env.PRIVATE_KEY),
    webhookSecret,
    imageUrlSecret: env.IMAGE_URL_SECRET || webhookSecret,
    publicUrl: (env.PUBLIC_URL || `http://localhost:${port}`).replace(
      /\/+$/,
      '',
    ),
    port,
    host: env.HOST || '0.0.0.0',
    // memory only; usually shorter than the link TTL: a link outliving the cache entry re-downloads the artifact
    cacheTtlHours: Math.max(0, num(env.CACHE_TTL_HOURS, 24)),
    cacheMaxBytes: Math.max(0, num(env.CACHE_MAX_BYTES, 256 * MiB)),
    imageUrlTtlHours,
    maxArtifactBytes: num(env.MAX_ARTIFACT_BYTES, 64 * MiB),
    maxFileBytes: num(env.MAX_FILE_BYTES, 16 * MiB),
    imageRateLimitPerMinute: Math.max(
      0,
      num(env.IMAGE_RATE_LIMIT_PER_MINUTE, 120),
    ),
    imageRateLimitBurst: Math.max(1, num(env.IMAGE_RATE_LIMIT_BURST, 30)),
    trustProxyHeader: env.TRUST_PROXY_HEADER?.trim().toLowerCase() || undefined,
    maxConcurrentDownloads: Math.max(
      1,
      Math.floor(num(env.MAX_CONCURRENT_DOWNLOADS, 2)),
    ),
    maxDownloadQueue: Math.max(0, Math.floor(num(env.MAX_DOWNLOAD_QUEUE, 50))),
    webhookProxyUrl: env.WEBHOOK_PROXY_URL || undefined,
    logLevel: env.LOG_LEVEL as Env['logLevel'],
    logFormat: env.LOG_FORMAT as Env['logFormat'],
    deployedCommit: env.DEPLOYED_COMMIT || undefined,
  };
};
