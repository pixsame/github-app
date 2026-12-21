export const MIN_SECRET_LENGTH = 16;

const PLACEHOLDERS = new Set([
  'development',
  'test',
  'secret',
  'changeme',
  'change-me',
  'password',
  'example',
]);

const weakReason = (name: string, value: string | undefined) => {
  if (!value) return `${name} is not set`;
  if (PLACEHOLDERS.has(value.toLowerCase())) {
    return `${name} is a placeholder value`;
  }
  if (value.length < MIN_SECRET_LENGTH) {
    return `${name} is shorter than ${MIN_SECRET_LENGTH} characters`;
  }
  return null;
};

/**
 * Problems that make a production start unsafe: the webhook secret (Probot
 * falls back to `development` when it is empty, which would let anyone forge
 * webhooks) and the image-link secret (which falls back to the webhook secret
 * when `IMAGE_URL_SECRET` is empty) must be real secrets. Empty outside
 * production, where the defaults are convenient for local development.
 */
export const productionEnvProblems = (
  raw: NodeJS.ProcessEnv = process.env,
): string[] => {
  if (raw.NODE_ENV !== 'production') return [];
  const problems = [
    weakReason('WEBHOOK_SECRET', raw.WEBHOOK_SECRET),
    weakReason('IMAGE_URL_SECRET', raw.IMAGE_URL_SECRET || raw.WEBHOOK_SECRET),
  ];
  return problems.filter((p): p is string => p !== null);
};

/** Throws when {@link productionEnvProblems} finds something; call before serving. */
export const assertSafeEnv = (raw: NodeJS.ProcessEnv = process.env): void => {
  const problems = productionEnvProblems(raw);
  if (problems.length > 0) {
    throw new Error(`Refusing to start in production: ${problems.join('; ')}`);
  }
};
