import { describe, expect, it } from 'vitest';
import { decodePrivateKey, readEnv } from './env.js';

describe('readEnv abuse protection knobs', () => {
  it('has safe defaults: no forwarded header trusted', () => {
    expect(readEnv({})).toMatchObject({
      imageRateLimitPerMinute: 120,
      trustProxyHeader: undefined,
      maxConcurrentDownloads: 2,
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
      cacheMaxBytes: 256 * 1024 ** 2,
      maxArtifactBytes: 64 * 1024 ** 2,
      maxFileBytes: 16 * 1024 ** 2,
      imageUrlTtlHours: 336,
    });
    expect(env).not.toHaveProperty('cacheDir');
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

describe('readEnv memory cache', () => {
  it('lets the cache TTL be shorter than the image link TTL', () => {
    expect(
      readEnv({ CACHE_TTL_HOURS: '6', IMAGE_URL_TTL_HOURS: '336' }),
    ).toMatchObject({ cacheTtlHours: 6, imageUrlTtlHours: 336 });
  });

  it('ignores CACHE_DIR and treats 0 as a cache that keeps nothing', () => {
    const env = readEnv({
      CACHE_DIR: '/data/cache',
      CACHE_TTL_HOURS: '0',
      CACHE_MAX_BYTES: '-5',
    });
    expect(env).not.toHaveProperty('cacheDir');
    expect(env).toMatchObject({ cacheTtlHours: 0, cacheMaxBytes: 0 });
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
