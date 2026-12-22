import { readFileSync, readdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nock from 'nock';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './index.js';
import {
  API,
  failingArtifactZip,
  fetchZip,
  HEAD_SHA,
  mockArtifact,
  mockAuth,
  mockNoConfig,
  mockRepoTree,
  png,
  pull,
  testEnv,
  workflowRunPayload,
} from './test-utils.js';

/** Every call into node:fs and node:fs/promises made through the mocked modules. */
const { fsCalls, record } = vi.hoisted(() => {
  const names: string[] = [];
  return {
    fsCalls: { names },
    record: (prefix: string, actual: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(actual).map(([name, value]) => [
          name,
          typeof value === 'function'
            ? (...args: unknown[]) => {
                names.push(`${prefix}.${name}`);
                return (value as (...a: unknown[]) => unknown)(...args);
              }
            : value,
        ]),
      ),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const recorded = record('fs', await importOriginal());
  return { ...recorded, default: recorded };
});
vi.mock('node:fs/promises', async (importOriginal) =>
  record('fs/promises', await importOriginal()),
);

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

const sourceDir = path.dirname(fileURLToPath(import.meta.url));

describe('no artifact data on disk', () => {
  it('uses no filesystem API during a full publish and an image request', async () => {
    const env = await testEnv();
    const handlers: ((
      req: IncomingMessage,
      res: ServerResponse,
    ) => Promise<boolean>)[] = [];
    const { Probot, ProbotOctokit } = await import('probot');
    const { privateKey } = await import('./test-utils.js');
    const probot = new Probot({
      appId: 123,
      privateKey,
      secret: 'test',
      logLevel: 'fatal',
      Octokit: ProbotOctokit.defaults({ retry: { enabled: false } }),
    });
    await probot.load(
      createApp({ env, fetchImpl: fetchZip(failingArtifactZip()) }),
      {
        cwd: process.cwd(),
        addHandler: ((h: never) => handlers.push(h)) as never,
      },
    );

    let comment = '';
    const scope = nock(API);
    mockAuth(scope);
    scope.get('/repos/o/r/pulls/7').reply(200, pull());
    mockNoConfig(scope);
    mockArtifact(scope);
    mockRepoTree({ 'README.md': '100644' });
    scope
      .get(`/repos/o/r/commits/${HEAD_SHA}/check-runs`)
      .query(true)
      .times(2)
      .reply(200, { total_count: 0, check_runs: [] })
      .post('/repos/o/r/check-runs')
      .times(2)
      .reply(201, { id: 1 })
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [])
      .post('/repos/o/r/issues/7/comments', (body: { body: string }) => {
        comment = body.body;
        return true;
      })
      .reply(201, { id: 2 });

    fsCalls.names.length = 0;
    await probot.receive({
      id: '1',
      name: 'workflow_run',
      payload: workflowRunPayload(),
    } as never);
    expect(scope.isDone()).toBe(true);

    const link = /https:\/\/vr\.example\.test(\/img\/[A-Za-z0-9_.-]+)/.exec(
      comment,
    );
    expect(link).not.toBeNull();
    // the image is served from memory: a hit needs no GitHub call apart from the installation token
    mockAuth(nock(API));
    const chunks: Buffer[] = [];
    const res = {
      writeHead: vi.fn(() => res),
      end: vi.fn((chunk?: Buffer) => {
        if (chunk) chunks.push(chunk);
      }),
    };
    const handled = await Promise.all(
      handlers.map((h) =>
        h(
          { url: link?.[1], method: 'GET', headers: {}, socket: {} } as never,
          res as never,
        ),
      ),
    );
    expect(handled).toContain(true);
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(Buffer.concat(chunks)).toEqual(png('baseline'));

    expect(fsCalls.names).toEqual([]);

    // the spy itself works: a call made here is seen
    readFileSync(fileURLToPath(import.meta.url));
    expect(fsCalls.names).toEqual(['fs.readFileSync']);
  });

  it('keeps node:fs and temp-dir helpers out of the app sources', () => {
    const files = readdirSync(sourceDir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .filter((f) => f !== 'test-utils.ts');
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = readFileSync(path.join(sourceDir, file), 'utf8');
      expect(text, file).not.toMatch(
        /from 'node:(fs|fs\/promises|os)'|from 'node:child_process'|createWriteStream|tmpdir/,
      );
    }
  });
});
