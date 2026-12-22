import { extractedBytes, type ExtractedFiles } from './artifacts.js';

export type ArtifactCache = {
  /** The files of an artifact, or `undefined` when absent or older than the TTL. Marks it recently used. */
  get: (key: string) => ExtractedFiles | undefined;
  /**
   * Stores an artifact and evicts expired and least recently used entries
   * until the total fits. An artifact bigger than the whole cache is not kept
   * (the caller still has it for the request at hand). A TTL of 0 keeps nothing.
   */
  set: (key: string, files: ExtractedFiles) => void;
  /** Bytes currently held (for tests and monitoring). */
  bytes: () => number;
  /** Number of artifacts currently held. */
  size: () => number;
};

type Slot = { files: ExtractedFiles; bytes: number; storedAt: number };

/**
 * In-memory artifact cache, bounded by bytes (LRU) and age (TTL counted from
 * when the artifact was stored). There is no timer: eviction happens on
 * `get` and `set`, so an idle process holds whatever it last had until the
 * next request, which is at most `maxBytes`. Content never leaves memory.
 */
export const createArtifactCache = ({
  maxBytes,
  ttlMs,
  now = Date.now,
}: {
  maxBytes: number;
  ttlMs: number;
  now?: () => number;
}): ArtifactCache => {
  // Map iteration order is insertion order: the first key is the least recently used
  const slots = new Map<string, Slot>();
  let total = 0;

  const drop = (key: string) => {
    const slot = slots.get(key);
    if (!slot) return;
    total -= slot.bytes;
    slots.delete(key);
  };

  const dropExpired = (at: number) => {
    for (const [key, slot] of slots) {
      if (at - slot.storedAt >= ttlMs) drop(key);
    }
  };

  return {
    bytes: () => total,
    size: () => slots.size,
    get: (key) => {
      const slot = slots.get(key);
      if (!slot) return undefined;
      if (now() - slot.storedAt >= ttlMs) {
        drop(key);
        return undefined;
      }
      slots.delete(key);
      slots.set(key, slot);
      return slot.files;
    },
    set: (key, files) => {
      drop(key);
      const at = now();
      dropExpired(at);
      const bytes = extractedBytes(files);
      if (ttlMs <= 0 || bytes > maxBytes) return;
      for (const oldest of slots.keys()) {
        if (total + bytes <= maxBytes) break;
        drop(oldest);
      }
      slots.set(key, { files, bytes, storedAt: at });
      total += bytes;
    },
  };
};
