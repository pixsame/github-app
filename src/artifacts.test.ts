import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MANIFEST_FILE_GLOB } from 'visual-regression-manifest';
import nock from 'nock';
import { ProbotOctokit } from 'probot';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ArtifactTooLargeError,
  assertSafeDownloadUrl,
  downloadArtifactZip,
  extractZip,
  findEntryFile,
  findManifestFiles,
  keepImagesAndManifests,
  listMatchingArtifacts,
  MAX_DOWNLOAD_REDIRECTS,
  type FetchLike,
} from './artifacts.js';
import { DEFAULT_CONFIG } from './config.js';
import {
  API,
  artifactListing,
  fetchZip,
  png,
  tmpDir,
  must,
  zipOf,
} from './test-utils.js';

const octokit = new ProbotOctokit({
  auth: { token: 'x' },
  retry: { enabled: false },
});

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

describe('listMatchingArtifacts', () => {
  it('paginates and filters by name globs', async () => {
    nock(API)
      .get('/repos/o/r/actions/runs/555/artifacts')
      .query({ per_page: '100' })
      .reply(
        200,
        {
          total_count: 3,
          artifacts: [
            ...artifactListing().artifacts,
            {
              id: 10,
              name: 'coverage',
              size_in_bytes: 1,
              expired: false,
              expires_at: null,
            },
          ],
        },
        {
          link: `<${API}/repos/o/r/actions/runs/555/artifacts?per_page=100&page=2>; rel="next"`,
        },
      )
      .get('/repos/o/r/actions/runs/555/artifacts')
      .query({ per_page: '100', page: '2' })
      .reply(200, {
        total_count: 3,
        artifacts: [
          {
            id: 11,
            name: 'test-2',
            size_in_bytes: 5,
            expired: true,
            expires_at: null,
          },
        ],
      });

    expect(
      await listMatchingArtifacts(octokit, 'o', 'r', 555, ['test*']),
    ).toEqual([
      {
        id: 9,
        name: 'test',
        sizeInBytes: 1234,
        expired: false,
        expiresAt: '2027-01-01T00:00:00Z',
      },
      {
        id: 11,
        name: 'test-2',
        sizeInBytes: 5,
        expired: true,
        expiresAt: null,
      },
    ]);
  });
});

describe('downloadArtifactZip redirects', () => {
  const zip = zipOf({ 'a.txt': 'hi' });
  const redirectTo = (location: string): ReturnType<FetchLike> =>
    Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location },
      }) as unknown as Awaited<ReturnType<FetchLike>>,
    );

  it('validates every hop, not just the first', async () => {
    nock(API)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .reply(302, '', { location: 'https://blob.example.test/9.zip' });
    const seen: string[] = [];
    const fetchImpl: FetchLike = (url, init) => {
      seen.push(url);
      expect(init?.redirect).toBe('manual');
      return url.startsWith('https://blob.example.test')
        ? redirectTo('http://127.0.0.1/internal')
        : fetchZip(zip)(url);
    };
    await expect(
      downloadArtifactZip(
        octokit,
        { owner: 'o', repo: 'r', artifactId: 9 },
        path.join(await tmpDir(), 'a.zip'),
        { maxBytes: 10_000, fetchImpl },
      ),
    ).rejects.toThrow(/not an allowed https URL/);
    expect(seen).toEqual(['https://blob.example.test/9.zip']);
  });

  it('follows safe hops, resolving relative locations', async () => {
    nock(API)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .reply(302, '', { location: 'https://blob.example.test/9.zip' });
    const seen: string[] = [];
    const fetchImpl: FetchLike = (url) => {
      seen.push(url);
      return seen.length === 1 ? redirectTo('/second.zip') : fetchZip(zip)(url);
    };
    const dest = path.join(await tmpDir(), 'a.zip');
    await downloadArtifactZip(
      octokit,
      { owner: 'o', repo: 'r', artifactId: 9 },
      dest,
      { maxBytes: 10_000, fetchImpl },
    );
    expect(seen).toEqual([
      'https://blob.example.test/9.zip',
      'https://blob.example.test/second.zip',
    ]);
  });

  it('stops after the hop limit', async () => {
    nock(API)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .reply(302, '', { location: 'https://blob.example.test/9.zip' });
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls += 1;
      return redirectTo('https://blob.example.test/again.zip');
    };
    await expect(
      downloadArtifactZip(
        octokit,
        { owner: 'o', repo: 'r', artifactId: 9 },
        path.join(await tmpDir(), 'a.zip'),
        { maxBytes: 10_000, fetchImpl },
      ),
    ).rejects.toThrow(/too many times/);
    expect(calls).toBe(MAX_DOWNLOAD_REDIRECTS + 1);
  });
});

describe('downloadArtifactZip', () => {
  it('follows the redirect manually and streams to disk', async () => {
    nock(API)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .reply(302, '', { location: 'https://blob.example.test/9.zip' });
    const zip = zipOf({ 'a.txt': 'hi' });
    const dest = path.join(await tmpDir(), 'nested', '9.zip');

    const bytes = await downloadArtifactZip(
      octokit,
      { owner: 'o', repo: 'r', artifactId: 9 },
      dest,
      { maxBytes: 10_000, fetchImpl: fetchZip(zip) },
    );
    expect(bytes).toBe(zip.length);
    expect(await readFile(dest)).toEqual(zip);
  });

  it('refuses oversized downloads before and while streaming', async () => {
    nock(API)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .times(2)
      .reply(302, '', { location: 'https://blob.example.test/9.zip' });
    const zip = zipOf({ 'a.txt': 'x'.repeat(500) });
    const dir = await tmpDir();

    await expect(
      downloadArtifactZip(
        octokit,
        { owner: 'o', repo: 'r', artifactId: 9 },
        path.join(dir, 'a.zip'),
        {
          maxBytes: 10,
          fetchImpl: fetchZip(zip),
        },
      ),
    ).rejects.toBeInstanceOf(ArtifactTooLargeError);
    await expect(
      downloadArtifactZip(
        octokit,
        { owner: 'o', repo: 'r', artifactId: 9 },
        path.join(dir, 'b.zip'),
        {
          maxBytes: 10,
          fetchImpl: fetchZip(zip, { contentLength: false }),
        },
      ),
    ).rejects.toBeInstanceOf(ArtifactTooLargeError);
  });

  it('fails clearly without a redirect or on a failed download', async () => {
    nock(API).get('/repos/o/r/actions/artifacts/9/zip').reply(200, '');
    const dir = await tmpDir();
    await expect(
      downloadArtifactZip(
        octokit,
        { owner: 'o', repo: 'r', artifactId: 9 },
        path.join(dir, 'a.zip'),
        {
          maxBytes: 10,
        },
      ),
    ).rejects.toThrow(/expected a redirect/);

    nock(API)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .reply(302, '', { location: 'https://blob.example.test/9.zip' });
    await expect(
      downloadArtifactZip(
        octokit,
        { owner: 'o', repo: 'r', artifactId: 9 },
        path.join(dir, 'a.zip'),
        {
          maxBytes: 10,
          fetchImpl: fetchZip(Buffer.alloc(0), { status: 403 }),
        },
      ),
    ).rejects.toThrow(/HTTP 403/);
  });
});

describe('extractZip', () => {
  it('extracts wanted files only and guards against zip slip', async () => {
    const dir = await tmpDir();
    const zipPath = path.join(dir, 'a.zip');
    await writeFile(
      zipPath,
      zipOf({
        'shots/a.png': png('a'),
        'shots/manifest.json': '{}',
        'shots/notes.txt': 'skip me',
        'big.png': Buffer.alloc(200),
        'dir/': Buffer.alloc(0),
      }),
    );
    const out = path.join(dir, 'out');

    const files = await extractZip(zipPath, out, {
      keep: keepImagesAndManifests,
      maxFileBytes: 100,
    });

    expect([...files.keys()].sort()).toEqual([
      'shots/a.png',
      'shots/manifest.json',
    ]);
    expect(await readFile(must(files.get('shots/a.png')).path)).toEqual(
      png('a'),
    );
    expect(must(files.get('shots/a.png')).size).toBe(png('a').length);
    expect(existsSync(path.join(out, 'big.png'))).toBe(false);
  });

  it('rejects a zip with escaping entry names instead of writing outside the target', async () => {
    const dir = await tmpDir();
    const zipPath = path.join(dir, 'evil.zip');
    await writeFile(zipPath, zipOf({ '../escape.png': png('evil') }));
    const out = path.join(dir, 'out');

    await expect(
      extractZip(zipPath, out, {
        keep: keepImagesAndManifests,
        maxFileBytes: 100,
      }),
    ).rejects.toThrow(/invalid relative path|absolute path/);
    expect(existsSync(path.join(dir, 'escape.png'))).toBe(false);
  });
});

describe('findEntryFile', () => {
  const zipPaths = [
    'cypress/e2e/__image_snapshots__/a.png',
    'e2e/__image_snapshots__/b.png',
    'examples/next/cypress/e2e/__image_snapshots__/c.png',
    'x/cypress/e2e/__image_snapshots__/c.png',
  ];

  it('matches exact, shorter and longer variants of the manifest path', () => {
    expect(
      findEntryFile(zipPaths, 'cypress/e2e/__image_snapshots__/a.png'),
    ).toBe(zipPaths[0]);
    expect(
      findEntryFile(zipPaths, 'cypress/e2e/__image_snapshots__/b.png'),
    ).toBe(zipPaths[1]);
    expect(
      findEntryFile(zipPaths, './cypress/e2e/__image_snapshots__/a.png'),
    ).toBe(zipPaths[0]);
  });

  it('returns null on ambiguity or no match', () => {
    expect(
      findEntryFile(zipPaths, 'cypress/e2e/__image_snapshots__/c.png'),
    ).toBeNull();
    expect(findEntryFile(zipPaths, 'nope.png')).toBeNull();
    // a non segment-aligned suffix does not count
    expect(findEntryFile(['xa.png'], 'a.png')).toBeNull();
  });
});

describe('findManifestFiles', () => {
  it('matches the manifest glob', () => {
    expect(
      findManifestFiles(
        [
          'b/visual-regression-manifest.e2e.json',
          'a/visual-regression-manifest.component.json',
          'visual-regression-manifest.json',
          'c/visual-regression-manifest.playwright.w0.json',
          'other.json',
          'notes/visual-regression-manifest.md',
        ],
        DEFAULT_CONFIG.manifestGlob,
      ),
    ).toEqual([
      'a/visual-regression-manifest.component.json',
      'b/visual-regression-manifest.e2e.json',
      'c/visual-regression-manifest.playwright.w0.json',
      'visual-regression-manifest.json',
    ]);
    expect(DEFAULT_CONFIG.manifestGlob).toBe(MANIFEST_FILE_GLOB);
    // an override narrows or moves the search, the app does not second-guess it
    expect(
      findManifestFiles(
        ['reports/vr.json', 'b/visual-regression-manifest.e2e.json'],
        'reports/*.json',
      ),
    ).toEqual(['reports/vr.json']);
  });
});

describe('assertSafeDownloadUrl', () => {
  it('accepts https URLs with a public-looking host', () => {
    expect(() =>
      assertSafeDownloadUrl('https://blob.example.test/9.zip?sig=abc'),
    ).not.toThrow();
  });

  it.each([
    'http://blob.example.test/9.zip',
    'file:///etc/passwd',
    'https://127.0.0.1/9.zip',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/9.zip',
    'https://localhost/9.zip',
    'https://app.localhost/9.zip',
    'https://intranet/9.zip',
    'https://svc.internal/9.zip',
    'https://user:pw@blob.example.test/9.zip',
    'not a url',
  ])('refuses %s', (url) => {
    expect(() => assertSafeDownloadUrl(url)).toThrow(/download URL/);
  });

  it('is enforced before anything is fetched', async () => {
    nock(API)
      .get('/repos/o/r/actions/artifacts/9/zip')
      .reply(302, '', { location: 'http://169.254.169.254/x' });
    let fetched = false;
    await expect(
      downloadArtifactZip(
        octokit,
        { owner: 'o', repo: 'r', artifactId: 9 },
        path.join(await tmpDir(), 'a.zip'),
        {
          maxBytes: 100,
          fetchImpl: () => {
            fetched = true;
            return fetchZip(zipOf({ 'a.png': png('a') }))('x');
          },
        },
      ),
    ).rejects.toThrow(/download URL/);
    expect(fetched).toBe(false);
  });
});

describe('extractZip zip bomb limits', () => {
  const zipAt = async (files: Record<string, Buffer | string>) => {
    const dir = await tmpDir();
    const zipPath = path.join(dir, 'a.zip');
    await writeFile(zipPath, zipOf(files));
    return { zipPath, out: path.join(dir, 'out') };
  };

  it('refuses archives with too many entries', async () => {
    const { zipPath, out } = await zipAt({
      'a.png': png('a'),
      'b.png': png('b'),
      'c.png': png('c'),
    });
    await expect(
      extractZip(zipPath, out, {
        keep: keepImagesAndManifests,
        maxFileBytes: 1000,
        maxEntries: 2,
      }),
    ).rejects.toBeInstanceOf(ArtifactTooLargeError);
  });

  it('refuses archives whose kept files add up to too much', async () => {
    const { zipPath, out } = await zipAt({
      'a.png': Buffer.alloc(600),
      'b.png': Buffer.alloc(600),
    });
    await expect(
      extractZip(zipPath, out, {
        keep: keepImagesAndManifests,
        maxFileBytes: 1000,
        maxTotalBytes: 1000,
      }),
    ).rejects.toBeInstanceOf(ArtifactTooLargeError);
  });

  it('does not count skipped files against the total', async () => {
    const { zipPath, out } = await zipAt({
      'a.png': Buffer.alloc(600),
      'notes.txt': Buffer.alloc(5000),
    });
    const files = await extractZip(zipPath, out, {
      keep: keepImagesAndManifests,
      maxFileBytes: 1000,
      maxTotalBytes: 1000,
    });
    expect([...files.keys()]).toEqual(['a.png']);
  });

  it.each([
    '../evil.png',
    '/abs.png',
    'a/../../evil.png',
    'a\\..\\..\\evil.png',
  ])(
    'rejects the archive for the unsafe entry name %s and writes nothing outside',
    async (name) => {
      const { zipPath, out } = await zipAt({
        [name]: png('e'),
        'ok.png': png('ok'),
      });
      await expect(
        extractZip(zipPath, out, {
          keep: keepImagesAndManifests,
          maxFileBytes: 1000,
        }),
      ).rejects.toThrow(/invalid relative path|absolute path/);
      expect(existsSync(path.join(out, '..', 'evil.png'))).toBe(false);
    },
  );
});
