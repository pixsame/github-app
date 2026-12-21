import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_LIMITS,
  checkBaselinePath,
  checkEntryBinding,
  checkEntryPaths,
  checkImageBytes,
  checkPngStructure,
  checkSnapshotDirs,
  MAX_PNG_DIMENSION,
  oneLine,
  unboundFields,
} from './approval-guard.js';
import { mergeManifests, type MergedEntry } from './manifest.js';
import { entry, HEAD_SHA, manifest, OTHER_SHA, png } from './test-utils.js';

describe('checkBaselinePath', () => {
  it.each([
    'cypress/e2e/__image_snapshots__/home_#0.png',
    'a/b c/(1)/ü.PNG',
    'shot.png',
    'console.png',
    'com10.png',
    'a b.png',
    'a/aux1.png',
    'a/nullable/x.png',
    'a/lpt.png',
    'a/com.png',
    'a/prn_x.png',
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
    ['con.png', 'reserved'],
    ['CON.png', 'reserved'],
    ['a/Prn.png', 'reserved'],
    ['a/aux/x.png', 'reserved'],
    ['a/nul.tar.png', 'reserved'],
    ['a/NUL.png', 'reserved'],
    ['a/com1.png', 'reserved'],
    ['a/COM9.png', 'reserved'],
    ['a/com0.png', 'reserved'],
    ['a/lpt1/x.png', 'reserved'],
    ['a/LPT9.png', 'reserved'],
    ['a/com\u00b9.png', 'reserved superscript'],
    ['a/LPT\u00b2.png', 'reserved superscript'],
    ['a/CONIN$.png', 'reserved'],
    ['a/conout$.png', 'reserved'],
    ['a/con .png', 'reserved with trailing space before the dot'],
    ['a/x.png:stream', 'colon'],
    ['a/x:y.png', 'colon'],
    ['a/x.png::$DATA', 'colon'],
    ['a/x<y.png', 'angle'],
    ['a/x>y.png', 'angle'],
    ['a/x"y.png', 'quote'],
    ['a/x|y.png', 'pipe'],
    ['a/x?y.png', 'question mark'],
    ['a/x*y.png', 'star'],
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

  it('gives each Windows rule its own reason', () => {
    expect(checkBaselinePath('a/con.png')).toMatch(/reserved device name/);
    expect(checkBaselinePath('a/x:y.png')).toMatch(/alternate data stream/);
    expect(checkBaselinePath('a/x*y.png')).toMatch(/not allowed on Windows/);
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

  it('allows a path that climbs out of the manifest directory but stays in the repository', () => {
    // manifest in `cypress/screenshots`, as the writers emit it
    const m = merged('../e2e/__image_snapshots__/home.png');
    expect(m.repoPaths.baseline).toBe(
      'cypress/e2e/__image_snapshots__/home.png',
    );
    expect(checkEntryPaths(m)).toBeNull();
    expect(checkEntryPaths(merged('./shots/home.png'))).toBeNull();
  });

  it('refuses `..` after a plain segment and paths that leave the repository', () => {
    expect(checkEntryPaths(merged('a/../../x.png'))).toMatch(/`\.\.`/);
    const outside = merged('../../../x.png');
    expect(outside.repoPaths.baseline).toBeNull();
    expect(checkEntryPaths(outside)).toEqual(expect.any(String));
  });

  it('refuses backslashes, drive letters and control characters in the manifest path', () => {
    expect(checkEntryPaths(merged('a\\b.png'))).toMatch(/backslash/);
    expect(checkEntryPaths(merged('C:/x.png'))).toMatch(/absolute/);
    expect(checkEntryPaths(merged('a\n.png'))).toMatch(/control/);
  });

  it('refuses a project directory that points into .github', () => {
    const m = merged('x.png', { projectDir: '.github/workflows' });
    expect(m.repoPaths.baseline).toBe('.github/workflows/x.png');
    expect(checkEntryPaths(m)).toMatch(/dot/);
  });

  it('refuses a baseline that climbs into .github from a project directory', () => {
    const m = merged('../../.github/x.png');
    expect(m.repoPaths.baseline).toBe('.github/x.png');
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

  it('skips what the manifest does not say and still checks the rest', () => {
    const ci = { provider: 'github' as const };
    expect(checkEntryBinding(merged('a.png', { ci }), expected)).toBeNull();
    expect(
      checkEntryBinding(
        merged('a.png', { ci: { ...ci, buildId: '556' } }),
        expected,
      ),
    ).toMatch(/run 556/);
  });

  it('reads the repository from ci.repositoryUrl when there is no repositoryName', () => {
    const at = (repositoryUrl: string) =>
      checkEntryBinding(
        merged('a.png', { ci: { provider: 'github', repositoryUrl } }),
        expected,
      );
    expect(at('https://github.com/o/r')).toBeNull();
    expect(at('https://github.com/o/r.git')).toBeNull();
    expect(at('git@github.com:O/R.git')).toBeNull();
    expect(at('https://github.com/x/y')).toMatch(/belongs to x\/y/);
  });
});

describe('unboundFields', () => {
  it('names what the manifest does not say', () => {
    expect(unboundFields(merged('a.png'))).toEqual([]);
    expect(unboundFields(merged('a.png', { ci: null }))).toEqual(['ci']);
    expect(
      unboundFields(merged('a.png', { ci: { provider: 'github' } })),
    ).toEqual(['ci.repositoryName', 'ci.buildId', 'ci.pullRequest.headSha']);
    expect(
      unboundFields(
        merged('a.png', {
          ci: {
            provider: 'github',
            repositoryUrl: 'https://github.com/o/r',
            buildId: '1',
            pullRequest: { number: 1, headSha: HEAD_SHA },
          },
        }),
      ),
    ).toEqual([]);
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

describe('checkPngStructure', () => {
  const withIhdr = (patch: (b: Buffer) => void) => {
    const bytes = Buffer.from(png('x'));
    patch(bytes);
    return bytes;
  };
  const refit = (bytes: Buffer) => {
    // recompute the IHDR CRC after editing its fields
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    return bytes;
  };

  it('accepts a well-formed PNG', () => {
    expect(checkPngStructure(png('ok', 1, 1))).toBeNull();
    expect(checkPngStructure(png('ok', MAX_PNG_DIMENSION, 5))).toBeNull();
  });

  it('refuses a bare signature, a wrong IHDR and a bad IHDR checksum', () => {
    expect(checkPngStructure(Buffer.from('89504e470d0a1a0a', 'hex'))).toMatch(
      /not a PNG/,
    );
    expect(
      checkPngStructure(
        Buffer.concat([
          Buffer.from('89504e470d0a1a0a', 'hex'),
          Buffer.from('this is not a png at all, only its signature'),
        ]),
      ),
    ).toMatch(/header/);
    expect(checkPngStructure(withIhdr((b) => b.writeUInt32BE(12, 8)))).toMatch(
      /header/,
    );
    expect(
      checkPngStructure(withIhdr((b) => b.write('IHDX', 12, 'latin1'))),
    ).toMatch(/header/);
    expect(checkPngStructure(withIhdr((b) => (b[16] = 99)))).toMatch(/header/);
  });

  it('refuses zero and absurd dimensions', () => {
    expect(
      checkPngStructure(refit(withIhdr((b) => b.writeUInt32BE(0, 16)))),
    ).toMatch(/size \(0x10\)/);
    expect(
      checkPngStructure(refit(withIhdr((b) => b.writeUInt32BE(0, 20)))),
    ).toMatch(/size/);
    expect(checkPngStructure(png('x', MAX_PNG_DIMENSION + 1, 1))).toMatch(
      /size/,
    );
    expect(checkPngStructure(png('x', 1, 2 ** 31))).toMatch(/size/);
  });

  it('refuses a file cut off before IEND or with a garbled end', () => {
    const bytes = png('x');
    expect(checkPngStructure(bytes.subarray(0, bytes.length - 12))).toMatch(
      /truncated/,
    );
    expect(
      checkPngStructure(Buffer.concat([bytes, Buffer.from('trailing')])),
    ).toMatch(/truncated/);
    expect(
      checkPngStructure(withIhdr((b) => b.writeUInt8(0, b.length - 1))),
    ).toMatch(/truncated/);
  });
});

describe('checkSnapshotDirs', () => {
  it('has no restriction by default', () => {
    expect(checkSnapshotDirs('any/where.png', [])).toBeNull();
  });

  it('allows paths below a configured directory only (segment aligned)', () => {
    const dirs = ['cypress/e2e/', './src/shots'];
    expect(checkSnapshotDirs('cypress/e2e/a/b.png', dirs)).toBeNull();
    expect(checkSnapshotDirs('src/shots/b.png', dirs)).toBeNull();
    expect(checkSnapshotDirs('cypress/e2e2/b.png', dirs)).toMatch(
      /snapshotDirs/,
    );
    expect(checkSnapshotDirs('docs/logo.png', dirs)).toMatch(/snapshotDirs/);
    expect(checkSnapshotDirs('CYPRESS/e2e/b.png', dirs)).toMatch(
      /snapshotDirs/,
    );
  });

  it('is applied by checkEntryPaths', () => {
    expect(
      checkEntryPaths(merged('shots/home.png'), ['cypress/screenshots/shots']),
    ).toBeNull();
    expect(checkEntryPaths(merged('shots/home.png'), ['other'])).toMatch(
      /snapshotDirs/,
    );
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
