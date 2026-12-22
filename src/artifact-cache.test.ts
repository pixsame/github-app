import { describe, expect, it } from 'vitest';
import { createArtifactCache } from './artifact-cache.js';
import type { ExtractedFiles } from './artifacts.js';

const files = (size: number): ExtractedFiles =>
  new Map([['a.png', Buffer.alloc(size)]]);

describe('createArtifactCache', () => {
  it('evicts least recently used entries to stay under maxBytes', () => {
    const cache = createArtifactCache({ maxBytes: 100, ttlMs: 1e9 });
    cache.set('a', files(40));
    cache.set('b', files(40));
    cache.get('a'); // a is now more recent than b
    cache.set('c', files(40));
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBeDefined();
    expect(cache.get('c')).toBeDefined();
    expect(cache.bytes()).toBe(80);
  });

  it('expires entries by age, counted from when they were stored', () => {
    let time = 0;
    const cache = createArtifactCache({
      maxBytes: 100,
      ttlMs: 1000,
      now: () => time,
    });
    cache.set('a', files(10));
    time = 900;
    expect(cache.get('a')).toBeDefined(); // reading does not extend the life
    time = 1000;
    expect(cache.get('a')).toBeUndefined();
    expect(cache.bytes()).toBe(0);
  });

  it('drops expired entries when storing, without a timer', () => {
    let time = 0;
    const cache = createArtifactCache({
      maxBytes: 1000,
      ttlMs: 1000,
      now: () => time,
    });
    cache.set('a', files(10));
    cache.set('b', files(10));
    time = 5000;
    cache.set('c', files(10));
    expect(cache.size()).toBe(1);
    expect(cache.bytes()).toBe(10);
  });

  it('does not keep an artifact bigger than the whole cache, nor anything with maxBytes 0', () => {
    const cache = createArtifactCache({ maxBytes: 50, ttlMs: 1e9 });
    cache.set('small', files(10));
    cache.set('huge', files(51));
    expect(cache.get('huge')).toBeUndefined();
    expect(cache.get('small')).toBeDefined();
    const off = createArtifactCache({ maxBytes: 0, ttlMs: 1e9 });
    off.set('a', files(1));
    expect(off.size()).toBe(0);
  });

  it('replaces an entry stored again under the same key', () => {
    const cache = createArtifactCache({ maxBytes: 100, ttlMs: 1e9 });
    cache.set('a', files(30));
    cache.set('a', files(20));
    expect(cache.bytes()).toBe(20);
    expect(cache.size()).toBe(1);
  });
});
