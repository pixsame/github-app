import { Probot, Server } from 'probot';
import { assertSafeEnv } from './env-guard.js';
import { readEnv } from './env.js';
import { createApp } from './index.js';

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
});

await server.load(createApp({ env }));
await server.start();

const shutdown = () => {
  void server.stop().finally(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
