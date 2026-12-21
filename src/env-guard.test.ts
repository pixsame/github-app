import { describe, expect, it } from 'vitest';
import { assertSafeEnv, productionEnvProblems } from './env-guard.js';

const strong = 'a-long-random-secret-0123456789';

describe('production env guard', () => {
  it('allows the defaults outside production', () => {
    expect(productionEnvProblems({})).toEqual([]);
    expect(productionEnvProblems({ NODE_ENV: 'development' })).toEqual([]);
    expect(() => assertSafeEnv({ NODE_ENV: 'test' })).not.toThrow();
  });

  it('refuses a missing or default webhook secret in production', () => {
    expect(() => assertSafeEnv({ NODE_ENV: 'production' })).toThrow(
      /WEBHOOK_SECRET is not set/,
    );
    expect(() =>
      assertSafeEnv({ NODE_ENV: 'production', WEBHOOK_SECRET: 'development' }),
    ).toThrow(/WEBHOOK_SECRET is a placeholder/);
    expect(() =>
      assertSafeEnv({ NODE_ENV: 'production', WEBHOOK_SECRET: 'Development' }),
    ).toThrow(/placeholder/);
  });

  it('refuses short secrets', () => {
    expect(() =>
      assertSafeEnv({ NODE_ENV: 'production', WEBHOOK_SECRET: 'short' }),
    ).toThrow(/shorter than 16/);
  });

  it('refuses a weak IMAGE_URL_SECRET, also when it falls back to the webhook secret', () => {
    expect(() =>
      assertSafeEnv({
        NODE_ENV: 'production',
        WEBHOOK_SECRET: strong,
        IMAGE_URL_SECRET: 'development',
      }),
    ).toThrow(/IMAGE_URL_SECRET is a placeholder/);
    expect(() =>
      assertSafeEnv({
        NODE_ENV: 'production',
        WEBHOOK_SECRET: strong,
        IMAGE_URL_SECRET: 'tiny',
      }),
    ).toThrow(/IMAGE_URL_SECRET is shorter/);
  });

  it('accepts strong secrets, with or without a separate image secret', () => {
    expect(() =>
      assertSafeEnv({ NODE_ENV: 'production', WEBHOOK_SECRET: strong }),
    ).not.toThrow();
    expect(() =>
      assertSafeEnv({
        NODE_ENV: 'production',
        WEBHOOK_SECRET: strong,
        IMAGE_URL_SECRET: `${strong}-image`,
      }),
    ).not.toThrow();
  });
});
