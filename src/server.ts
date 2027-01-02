import { Probot, Server } from 'probot';
import { assertSafeEnv } from './env-guard.js';
import { readEnv } from './env.js';
import { cleanupPartial, sweepCache } from './disk-cache.js';
import { createApp } from './index.js';
import { inFlightDirs } from './run.js';

assertSafeEnv();
const env = readEnv();

const server = new Server({
  Probot: Probot.defaults({
    appId: env.appId,
    privateKey: env.privateKey,
    secret: env.webhookSecret,
    logLevel: env.logLevel,
    logFormat: env.logFormat,
  }),
  port: env.port,
  host: env.host,
  webhookProxy: env.webhookProxyUrl,
  // the request log keeps the method and the URL only: no client address, user agent or cookie,
  // and no line at all for image links, whose signed token is in the path
  loggingOptions: {
    serializers: {
      req: (req: { method?: string; url?: string }) => ({
        method: req.method,
        url: req.url,
      }),
    },
    autoLogging: { ignore: (req) => req.url?.startsWith('/img/') ?? false },
  },
});

// leftovers of a crash (partial downloads and extractions) go before the first request is served
await cleanupPartial(env.cacheDir).catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('cache cleanup failed', error);
});

await server.load(createApp({ env }));
await server.start();

const sweep = () =>
  sweepCache(env.cacheDir, {
    ttlMs: env.cacheTtlHours * 3600_000,
    maxBytes: env.cacheMaxBytes,
    protect: inFlightDirs,
  }).catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.error('cache sweep failed', error);
  });
void sweep();
const timer = setInterval(sweep, 3600_000);

const shutdown = () => {
  clearInterval(timer);
  void server.stop().finally(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
