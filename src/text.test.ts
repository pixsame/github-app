import { describe, expect, it } from 'vitest';
import { codeText, mdText } from './text.js';

describe('mdText', () => {
  it('flattens newlines and control characters', () => {
    expect(mdText('a\nb\r\nc\u0000d e')).toBe('a b c d e');
  });

  it('neutralises html, comments and markdown', () => {
    expect(mdText('<!-- hide')).toBe('&lt;\\!-- hide');
    expect(mdText('<img src=x onerror=1>')).toBe('&lt;img src=x onerror=1&gt;');
    expect(mdText('[x](http://e) `c` *b* _i_ | #1')).toBe(
      '\\[x\\]\\(http://e\\) \\`c\\` \\*b\\* \\_i\\_ \\| \\#1',
    );
    expect(mdText('&amp;')).toBe('&amp;amp;');
  });

  it('breaks @ mentions', () => {
    const out = mdText('hi @octocat and @org/team');
    expect(out).not.toMatch(/@[A-Za-z]/);
    expect(out.replace(/\u200b/g, '')).toBe('hi @octocat and @org/team');
  });

  it('strips invisible and bidi characters', () => {
    expect(mdText('a\u202eb\u200bc\ufeffd')).toBe('abcd');
  });

  it('caps the length', () => {
    expect(mdText('x'.repeat(1000), 50).length).toBeLessThanOrEqual(50);
  });
});

describe('codeText', () => {
  it('stays on one line without backticks', () => {
    expect(codeText('a`b\nc')).toBe('ab c');
  });
});
