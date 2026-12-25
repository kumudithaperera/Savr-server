import type { FastifyInstance } from 'fastify';

import { sha256 } from '../lib/ai-cache.js';
import { badRequest } from '../lib/errors.js';
import { requireQuery } from '../lib/query.js';
import type { Store, StoreEntry } from '../lib/store.js';
import type { FoodMacros, FoodMicros, NutritionSource, SearchOptions, SourcedNutrition } from '../services/nutrition.js';

interface NutritionDeps {
  nutrition: {
    search(query: string, options?: SearchOptions): Promise<SourcedNutrition | null>;
  };
  store?: Store;
}

interface NutritionBody {
  query?: unknown;
}

interface NutritionBatchBody {
  queries?: unknown;
}

export interface NutritionResultDto {
  macros: FoodMacros;
  micros: FoodMicros;
  source: NutritionSource;
}

const MAX_BATCH_QUERIES = 30;
const BATCH_CONCURRENCY = 4;
const MAX_QUERY_LENGTH = 200;

const REF_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30d for USDA / OFF
const AI_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7d for DeepSeek estimates
const MISS_CACHE_TTL_SECONDS = 24 * 60 * 60; // 1d for null misses

interface CachedNutrition {
  result: SourcedNutrition | null;
}

function normalizeNutritionQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function nutritionCacheKey(query: string): string {
  return `nutr:v1:${sha256(normalizeNutritionQuery(query))}`;
}

function ttlFor(result: SourcedNutrition | null): number {
  if (!result) return MISS_CACHE_TTL_SECONDS;
  return result.source === 'deepseek' ? AI_CACHE_TTL_SECONDS : REF_CACHE_TTL_SECONDS;
}

function toDto(result: SourcedNutrition | null): NutritionResultDto | null {
  return result ? { ...result.nutrition, source: result.source } : null;
}

async function runBounded<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  async function next(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

/**
 * Registers `POST /nutrition` and `POST /nutrition/batch`.
 *
 * Results are cached in the shared Redis store (30d for USDA/OFF, 7d for
 * DeepSeek, 1d for misses) and coalesced in-process so repeated or concurrent
 * recipe checks don't hammer USDA or trigger unnecessary DeepSeek fallbacks.
 */
export function registerNutritionRoute(app: FastifyInstance, deps: NutritionDeps): void {
  const { store } = deps;
  const inflight = new Map<string, Promise<SourcedNutrition | null>>();
  /** Lookups whose null came from an outage or a spent cap, not a real miss. */
  const unconfirmed = new WeakSet<Promise<SourcedNutrition | null>>();

  function startSearch(query: string): Promise<SourcedNutrition | null> {
    let failed = false;
    const pending: Promise<SourcedNutrition | null> = deps.nutrition
      .search(query, { onUnconfirmed: () => (failed = true) })
      .then((result) => {
        if (failed) unconfirmed.add(pending);
        return result;
      });
    return pending;
  }

  async function lookupUncached(query: string, normKey: string): Promise<SourcedNutrition | null> {
    const existing = inflight.get(normKey);
    if (existing) return existing;

    const search = startSearch(query);
    const promise = (async () => {
      const result = await search;
      if (store && !unconfirmed.has(search)) {
        try {
          await store.setJson(normKey, { result } satisfies CachedNutrition, ttlFor(result));
        } catch {
          // Cache writes are best-effort.
        }
      }
      return result;
    })();

    inflight.set(normKey, promise);
    try {
      return await promise;
    } finally {
      if (inflight.get(normKey) === promise) inflight.delete(normKey);
    }
  }

  async function resolveOne(query: string): Promise<SourcedNutrition | null> {
    const key = nutritionCacheKey(query);
    if (store) {
      const cached = await store.getJson<CachedNutrition>(key);
      if (cached) return cached.result;
    }
    return lookupUncached(query, key);
  }

  app.post<{ Body: NutritionBody }>('/nutrition', async (request) => {
    const query = requireQuery(request.body?.query);
    const nutrition = await resolveOne(query);
    return nutrition
      ? { ...nutrition.nutrition, source: nutrition.source }
      : { macros: null, micros: null, source: null };
  });

  app.post<{ Body: NutritionBatchBody }>('/nutrition/batch', async (request) => {
    const raw = request.body?.queries;
    if (!Array.isArray(raw)) {
      throw badRequest("'queries' must be an array of food names.");
    }

    // Deduplicate while preserving the caller's strings so `results[q]` maps cleanly.
    const unique: { raw: string; key: string }[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string') {
        throw badRequest("Each entry in 'queries' must be a string.");
      }
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > MAX_QUERY_LENGTH) {
        throw badRequest(`Each query must be 1-${MAX_QUERY_LENGTH} characters.`);
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      unique.push({ raw: trimmed, key: nutritionCacheKey(trimmed) });
    }

    if (unique.length > MAX_BATCH_QUERIES) {
      throw badRequest(`'queries' must not exceed ${MAX_BATCH_QUERIES} unique entries.`);
    }

    const results: Record<string, NutritionResultDto | null> = {};
    if (unique.length === 0) return { results };

    // Read all cached entries in one batched Redis round trip.
    const keys = unique.map((u) => u.key);
    const cachedEntries: (CachedNutrition | null)[] = store
      ? store.mgetJson
        ? await store.mgetJson<CachedNutrition>(keys)
        : await Promise.all(keys.map((k) => store.getJson<CachedNutrition>(k)))
      : keys.map(() => null);

    const misses: { raw: string; key: string }[] = [];
    for (let i = 0; i < unique.length; i++) {
      const entry = cachedEntries[i];
      if (entry) {
        results[unique[i].raw] = toDto(entry.result);
      } else {
        misses.push(unique[i]);
      }
    }

    if (misses.length > 0) {
      const toCache: StoreEntry[] = [];
      await runBounded(misses, BATCH_CONCURRENCY, async ({ raw: q, key }) => {
        // Coalesce concurrent requests on the same normalized query; skip
        // double-writing when store.msetJson will batch them below.
        let pending = inflight.get(key);
        let owner = false;
        if (!pending) {
          owner = true;
          pending = startSearch(q);
          inflight.set(key, pending);
        }
        try {
          const found = await pending;
          results[q] = toDto(found);
          if (owner && store && !unconfirmed.has(pending)) {
            toCache.push({
              key,
              value: { result: found } satisfies CachedNutrition,
              ttlSeconds: ttlFor(found),
            });
          }
        } finally {
          if (owner && inflight.get(key) === pending) inflight.delete(key);
        }
      });

      if (store && toCache.length > 0) {
        try {
          if (store.msetJson) {
            await store.msetJson(toCache);
          } else {
            await Promise.all(toCache.map((e) => store.setJson(e.key, e.value, e.ttlSeconds)));
          }
        } catch {
          // Cache writes are best-effort.
        }
      }
    }

    return { results };
  });
}
