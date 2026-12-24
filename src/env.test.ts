import { describe, expect, it } from 'vitest';
import { decodePrivateKey, readEnv } from './env.js';

describe('readEnv abuse protection knobs', () => {
  it('has safe defaults: no forwarded header trusted', () => {
    expect(readEnv({})).toMatchObject({
      imageRateLimitPerMinute: 120,
      trustProxyHeader: undefined,
      maxConcurrentDownloads: 1,
    });
  });

  it('reads and normalises them', () => {
    expect(
      readEnv({
        IMAGE_RATE_LIMIT_PER_MINUTE: '0',
        TRUST_PROXY_HEADER: ' CF-Connecting-IP ',
        MAX_CONCURRENT_DOWNLOADS: '0',
      }),
    ).toMatchObject({
      imageRateLimitPerMinute: 0,
      trustProxyHeader: 'cf-connecting-ip',
      maxConcurrentDownloads: 1,
    });
  });
});

describe('readEnv', () => {
  it('applies defaults', () => {
    const env = readEnv({});
    expect(env).toMatchObject({
      appId: undefined,
      privateKey: undefined,
      webhookSecret: 'development',
      imageUrlSecret: 'development',
      publicUrl: 'http://localhost:3100',
      port: 3100,
      host: '0.0.0.0',
      cacheTtlHours: 24,
      cacheMaxBytes: 1073741824,
      maxArtifactBytes: 268435456,
      maxFileBytes: 16777216,
      maxConcurrentDownloads: 1,
      imageUrlTtlHours: 336,
    });
    expect(env.cacheDir).toContain('pixsame-github-app');
  });

  it('reads and normalises the given values', () => {
    const env = readEnv({
      APP_ID: '7',
      WEBHOOK_SECRET: 'w',
      IMAGE_URL_SECRET: 'i',
      PUBLIC_URL: 'https://vr.example.test///',
      PORT: '4000',
      CACHE_TTL_HOURS: 'nope',
      MAX_FILE_BYTES: '10',
      LOG_LEVEL: 'debug',
    });
    expect(env).toMatchObject({
      appId: '7',
      webhookSecret: 'w',
      imageUrlSecret: 'i',
      publicUrl: 'https://vr.example.test',
      port: 4000,
      cacheTtlHours: 24,
      maxFileBytes: 10,
      logLevel: 'debug',
    });
  });
});

describe('readEnv cache limits', () => {
  it('may keep artifacts for less time than an image link lives', () => {
    expect(
      readEnv({ CACHE_TTL_HOURS: '24', IMAGE_URL_TTL_HOURS: '48' }),
    ).toMatchObject({ cacheTtlHours: 24, imageUrlTtlHours: 48 });
  });

  it('keeps a longer cache TTL when asked to', () => {
    expect(readEnv({ CACHE_TTL_HOURS: '1000' })).toMatchObject({
      cacheTtlHours: 1000,
    });
  });

  it('keeps the artifact cap below the cache cap, so a zip and its content fit together', () => {
    expect(
      readEnv({
        CACHE_MAX_BYTES: '1000',
        MAX_ARTIFACT_BYTES: '5000',
        MAX_FILE_BYTES: '5000',
      }),
    ).toMatchObject({
      cacheMaxBytes: 1000,
      maxArtifactBytes: 500,
      maxFileBytes: 500,
    });
    expect(
      readEnv({ CACHE_MAX_BYTES: '0', MAX_ARTIFACT_BYTES: '-4' }),
    ).toMatchObject({ cacheMaxBytes: 1, maxArtifactBytes: 1 });
  });
});

describe('decodePrivateKey', () => {
  const pem =
    '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';

  it('keeps a PEM and unescapes literal \\n', () => {
    expect(decodePrivateKey(pem)).toBe(pem);
    expect(decodePrivateKey(pem.replace(/\n/g, '\\n'))).toBe(pem);
  });

  it('decodes a base64 single line', () => {
    expect(decodePrivateKey(Buffer.from(pem).toString('base64'))).toBe(pem);
  });

  it('passes through empty values', () => {
    expect(decodePrivateKey(undefined)).toBeUndefined();
    expect(decodePrivateKey('')).toBeUndefined();
  });
});

describe('readEnv /setup settings', () => {
  it('is off by default and trims the credentials', () => {
    expect(readEnv({})).toMatchObject({
      githubClientId: undefined,
      githubClientSecret: undefined,
      setupDocsUrl: 'https://pixsame.com/docs/integrations/github-app/',
    });
    expect(
      readEnv({
        GITHUB_CLIENT_ID: ' Iv1.abc ',
        GITHUB_CLIENT_SECRET: ' s ',
        SETUP_DOCS_URL: 'https://x.test/d',
      }),
    ).toMatchObject({
      githubClientId: 'Iv1.abc',
      githubClientSecret: 's',
      setupDocsUrl: 'https://x.test/d',
    });
  });
});
