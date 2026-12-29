import { createHash } from 'node:crypto';
import type { SourceProvenance } from '@onboarding/shared';

export interface VectorCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  minScore?: number;
}

export type RetrievalCacheStatus = 'hit' | 'miss' | 'coalesced' | 'bypass';

export interface VectorRetrieval {
  sources: SourceProvenance[];
  cacheStatus: RetrievalCacheStatus;
}

export interface RankedReferences {
  revision: string;
  matches: { id: string; rowRevision: string; score: number }[];
}

interface SearchResult {
  sources: SourceProvenance[];
  references?: RankedReferences;
}

interface CacheEntry {
  references: RankedReferences;
  expiresAt: number;
}

export function vectorCacheKey(
  query: string,
  scopes: string[],
  profile: string,
  limit: number,
  minScore: number,
) {
  return createHash('sha256')
    .update(JSON.stringify([profile, limit, minScore, scopes, query]))
    .digest('hex');
}

// Never retain a prompt, embedding, passage or final answer in the LRU. Each reader
// independently checks visibility and loads the current rows from its database snapshot.
export class PgvectorRetrievalCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<VectorRetrieval>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor({ maxEntries = 128, ttlMs = 60_000 }: VectorCacheOptions = {}) {
    this.maxEntries = Number.isSafeInteger(maxEntries) ? Math.min(maxEntries, 4096) : 0;
    this.ttlMs = Number.isSafeInteger(ttlMs) ? ttlMs : 0;
  }

  async retrieve(
    key: string,
    revalidate: (references: RankedReferences) => Promise<SourceProvenance[] | undefined>,
    search: (captureRevision: boolean) => Promise<SearchResult>,
  ): Promise<VectorRetrieval> {
    if (this.maxEntries <= 0 || this.ttlMs <= 0) {
      return { sources: (await search(false)).sources, cacheStatus: 'bypass' };
    }

    // Register before validating an old entry so a publication does not produce
    // one refresh per concurrent reader. A waiter still checks the current snapshot.
    const pending = this.pending.get(key);
    if (pending) {
      const result = await pending;
      const current = await this.read(key, revalidate);
      if (current) {
        return {
          sources: current,
          cacheStatus: result.cacheStatus === 'hit' ? 'hit' : 'coalesced',
        };
      }
    }

    // Unprovable versions are never shared. Bound the number of outstanding keys as well.
    if (pending || this.pending.size >= this.maxEntries) {
      return { sources: (await search(false)).sources, cacheStatus: 'bypass' };
    }
    const task = this.refresh(key, revalidate, search);
    this.pending.set(key, task);
    try {
      return await task;
    } finally {
      this.pending.delete(key);
    }
  }

  private async read(
    key: string,
    revalidate: (references: RankedReferences) => Promise<SourceProvenance[] | undefined>,
  ) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const current =
      entry.expiresAt > Date.now()
        ? await revalidate(entry.references).catch(() => undefined)
        : undefined;
    if (this.entries.get(key) === entry) {
      this.entries.delete(key);
      if (current) this.entries.set(key, entry);
    }
    return current;
  }

  private async refresh(
    key: string,
    revalidate: (references: RankedReferences) => Promise<SourceProvenance[] | undefined>,
    search: (captureRevision: boolean) => Promise<SearchResult>,
  ): Promise<VectorRetrieval> {
    const current = await this.read(key, revalidate);
    if (current) return { sources: current, cacheStatus: 'hit' };
    const result = await search(true);
    if (!result.references || Buffer.byteLength(JSON.stringify(result.references)) > 64 * 1024) {
      return { sources: result.sources, cacheStatus: 'bypass' };
    }
    this.entries.set(key, { references: result.references, expiresAt: Date.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    return { sources: result.sources, cacheStatus: 'miss' };
  }
}
