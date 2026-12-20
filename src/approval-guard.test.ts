import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_LIMITS,
  checkBaselinePath,
  checkEntryBinding,
  checkEntryPaths,
  checkImageBytes,
  oneLine,
} from './approval-guard.js';
import { mergeManifests, type MergedEntry } from './manifest.js';
import { entry, HEAD_SHA, manifest, OTHER_SHA, png } from './test-utils.js';

describe('checkBaselinePath', () => {
  it.each([
    'cypress/e2e/__image_snapshots__/home_#0.png',
    'a/b c/(1)/ü.PNG',
    'shot.png',
  ])('allows %s', (path) => {
    expect(checkBaselinePath(path)).toBeNull();
  });

  it.each([
    ['', 'empty'],
    ['../x.png', '..'],
    ['a/../../x.png', '..'],
    ['a/./x.png', '.'],
    ['a//x.png', 'empty'],
    ['/etc/x.png', 'absolute'],
    ['C:/x.png', 'absolute'],
    ['C:x.png', 'absolute'],
    ['a\\..\\x.png', 'backslash'],
    ['a/b\\c.png', 'backslash'],
    ['a/x.png\0.txt', 'control'],
    ['a/x\n.png', 'control'],
    ['.github/workflows/ci.png', 'dot'],
    ['.GitHub/x.png', 'dot'],
    ['a/.git/x.png', 'dot'],
    ['.git/x.png', 'dot'],
    ['a/.hidden.png', 'dot'],
    ['GIT~1/x.png', 'ambiguous'],
    ['git~2/x.png', 'ambiguous'],
    ['a./x.png', 'ambiguous'],
    ['a /x.png', 'ambiguous'],
    ['node_modules/p/x.png', 'node_modules'],
    ['a/Node_Modules/x.png', 'node_modules'],
    ['a/x.svg', 'png'],
    ['a/x.png.js', 'png'],
    ['a/x', 'png'],
    ['a/x.png/', 'empty'],
    [`a/${'b'.repeat(300)}.png`, 'over-long'],
    [`${'a/'.repeat(30)}x.png`, 'deep'],
    [`${'a'.repeat(1100)}.png`, 'long'],
  ])('refuses %j', (path, why) => {
    expect(checkBaselinePath(path), why).toEqual(expect.any(String));
  });

  it('refuses a missing path', () => {
    expect(checkBaselinePath(null)).toEqual(expect.any(String));
  });
});

const merged = (baselinePath: string, manifestOverrides = {}) =>
  mergeManifests([
    {
      artifactId: 9,
      artifactName: 't',
      zipPath: 'm.json',
      manifest: manifest(
        [
          entry({
            images: {
              baseline: { path: baselinePath },
              actual: { path: 'x.actual.png' },
              diff: { path: null },
            },
          }),
        ],
        manifestOverrides,
      ),
    },
  ]).entries[0] as MergedEntry;

describe('checkEntryPaths', () => {
  it('allows a normal baseline', () => {
    expect(checkEntryPaths(merged('shots/home.png'))).toBeNull();
  });

  it('refuses a project-relative path that climbs out of its project directory, even when it stays in the repository', () => {
    // projectDir `app`, `../other/x.png` normalises to `other/x.png` inside the repo
    const m = merged('../other/x.png', {
      projectRoot: '/w/app',
      ci: {
        provider: 'github',
        repository: 'o/r',
        workspace: '/w',
        runId: '555',
      },
    });
    expect(m.repoPaths.baseline).toBe('other/x.png');
    expect(checkEntryPaths(m)).toMatch(/`\.\.`/);
  });

  it('refuses a project directory that points into .github', () => {
    const m = merged('x.png', {
      projectRoot: '/w/.github/workflows',
      ci: {
        provider: 'github',
        repository: 'o/r',
        workspace: '/w',
        runId: '555',
      },
    });
    expect(m.repoPaths.baseline).toBe('.github/workflows/x.png');
    expect(checkEntryPaths(m)).toMatch(/dot/);
  });
});

describe('checkEntryBinding', () => {
  const expected = {
    repository: 'o/r',
    expectedHeadSha: HEAD_SHA,
    runId: 555,
  };

  it('accepts a manifest of this repository, run and commit', () => {
    expect(checkEntryBinding(merged('a.png'), expected)).toBeNull();
  });

  it('refuses another repository, run or commit', () => {
    expect(
      checkEntryBinding(merged('a.png'), { ...expected, repository: 'x/y' }),
    ).toMatch(/belongs to o\/r/);
    expect(
      checkEntryBinding(merged('a.png'), { ...expected, runId: 556 }),
    ).toMatch(/run 555/);
    expect(
      checkEntryBinding(merged('a.png'), {
        ...expected,
        expectedHeadSha: OTHER_SHA,
      }),
    ).toMatch(/written for commit/);
  });

  it('has nothing to compare without CI metadata', () => {
    expect(
      checkEntryBinding(merged('a.png', { ci: null }), expected),
    ).toBeNull();
  });
});

describe('checkImageBytes', () => {
  it('accepts PNG bytes, with or without a matching hash', () => {
    const bytes = png('ok');
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(checkImageBytes(bytes)).toBeNull();
    expect(checkImageBytes(bytes, hash)).toBeNull();
    expect(checkImageBytes(bytes, hash.toUpperCase())).toBeNull();
  });

  it('refuses other formats, truncated files and a wrong hash', () => {
    expect(checkImageBytes(Buffer.from('<html></html>'))).toMatch(/not a PNG/);
    expect(checkImageBytes(Buffer.from('GIF89a'))).toMatch(/not a PNG/);
    expect(checkImageBytes(png('x').subarray(0, 4))).toMatch(/not a PNG/);
    expect(checkImageBytes(Buffer.alloc(0))).toMatch(/not a PNG/);
    expect(checkImageBytes(png('x'), 'f'.repeat(64))).toMatch(/hash/);
  });

  it('refuses an image over the size limit', () => {
    const big = Buffer.concat([
      png(''),
      Buffer.alloc(APPROVAL_LIMITS.maxFileBytes),
    ]);
    expect(checkImageBytes(big)).toMatch(/too large/);
  });
});

describe('oneLine', () => {
  it('flattens newlines and control characters and clips', () => {
    expect(oneLine('a\n\nCo-authored-by: x <x@y>\r\tz')).toBe(
      'a Co-authored-by: x <x@y> z',
    );
    expect(oneLine('x'.repeat(500))).toHaveLength(100);
    expect(oneLine('a\u2028b')).toBe('a b');
  });
});
