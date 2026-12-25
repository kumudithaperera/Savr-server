import { monthKey } from './period.js';
import type { Store } from './store.js';

/**
 * Monthly counters for every AI call the server makes, and for every call one
 * of the caches saved. Read by `/health`, so a cost change shows up as numbers
 * rather than as a guess. Recipe tags never cost a call of their own: they
 * come from an extraction or moderation answer (`facetsFromExtraction`,
 * `facetsReused`, `facetsCacheHit`) or from rules (`facetsFromRules`).
 *
 * Calls = requests actually sent to a model. Saves = a request that would have
 * been sent before the caches existed.
 */
export const AI_CALLS = ['geminiText', 'geminiVideo', 'deepseek', 'moderate', 'improve', 'foodProfile'] as const;
export const AI_SAVES = [
  'jsonLdParse',
  'extractNegativeHit',
  'facetsFromExtraction',
  'facetsCacheHit',
  'facetsReused',
  'facetsFromRules',
  'moderateCacheHit',
  'moderateBodySkipped',
  'improveCacheHit',
  'foodProfileCacheHit',
] as const;
export type AiStat = (typeof AI_CALLS)[number] | (typeof AI_SAVES)[number];

const STATS_TTL_SECONDS = 60 * 24 * 60 * 60;

export const aiStatsKey = (stat: AiStat, now: Date) => `stats:ai:${stat}:${monthKey(now)}`;

/** Counts one or more events. Never throws: a stats write must not fail the request. */
export async function countAi(store: Store, stat: AiStat, by = 1): Promise<void> {
  if (by <= 0) return;
  try {
    const key = aiStatsKey(stat, new Date());
    if (store.incrByWithTtl) {
      await store.incrByWithTtl(key, by, STATS_TTL_SECONDS);
      return;
    }
    for (let i = 0; i < by; i++) await store.incrWithTtl(key, STATS_TTL_SECONDS);
  } catch {
    // stats are best-effort
  }
}

export async function readAiStats(
  store: Store,
  now: Date,
): Promise<{ calls: Record<string, number>; saved: Record<string, number> }> {
  const allStats: readonly AiStat[] = [...AI_CALLS, ...AI_SAVES];
  const keys = allStats.map((name) => aiStatsKey(name, now));

  const values = store.mgetJson
    ? await store.mgetJson<number>(keys)
    : await Promise.all(keys.map((key) => store.getJson<number>(key)));

  const calls: Record<string, number> = {};
  for (let i = 0; i < AI_CALLS.length; i++) {
    calls[AI_CALLS[i]] = values[i] ?? 0;
  }
  const saved: Record<string, number> = {};
  for (let i = 0; i < AI_SAVES.length; i++) {
    saved[AI_SAVES[i]] = values[AI_CALLS.length + i] ?? 0;
  }
  return { calls, saved };
}
