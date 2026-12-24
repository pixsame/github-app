import type { ApplicationFunction } from 'probot';
import type { FetchLike } from './artifacts.js';
import { assertSafeEnv } from './env-guard.js';
import { readEnv, type Env } from './env.js';
import { handleCheckRun } from './handlers/check-run.js';
import { handleIssueComment } from './handlers/issue-comment.js';
import { handleMarketplacePurchase } from './handlers/marketplace-purchase.js';
import { handleWorkflowRun } from './handlers/workflow-run.js';
import { createHealthHandler, createImageHandler } from './images.js';
import { resolveImage } from './run.js';
import { createSetupHandler } from './setup.js';

export type AppDeps = {
  env: Env;
  /** Overridable for tests; downloads the pre-signed artifact URL. */
  fetchImpl?: FetchLike;
};

export const createApp =
  ({ env, fetchImpl }: AppDeps): ApplicationFunction =>
  (app, options) => {
    const deps = { fetchImpl };
    app.on('workflow_run.completed', (context) =>
      handleWorkflowRun(context, env, deps),
    );
    app.on('check_run.requested_action', (context) =>
      handleCheckRun(context, env, deps),
    );
    app.on('issue_comment.created', (context) =>
      handleIssueComment(context, env, deps),
    );
    app.on('marketplace_purchase', handleMarketplacePurchase);

    options.addHandler?.(
      createHealthHandler({ deployedCommit: env.deployedCommit }),
    );
    options.addHandler?.(
      createImageHandler({
        secret: env.imageUrlSecret,
        rateLimit: {
          perMinute: env.imageRateLimitPerMinute,
          burst: env.imageRateLimitBurst,
          trustProxyHeader: env.trustProxyHeader,
        },
        resolve: async (ref) =>
          resolveImage(await app.auth(ref.i), ref, env, deps),
      }),
    );
    options.addHandler?.(
      createSetupHandler({
        clientId: env.githubClientId,
        clientSecret: env.githubClientSecret,
        publicUrl: env.publicUrl,
        docsUrl: env.setupDocsUrl,
        log: (level, fields, message) => app.log[level](fields, message),
        rateLimit: {
          perMinute: env.imageRateLimitPerMinute,
          burst: env.imageRateLimitBurst,
          trustProxyHeader: env.trustProxyHeader,
        },
      }),
    );
  };

assertSafeEnv();

export default createApp({ env: readEnv() });
