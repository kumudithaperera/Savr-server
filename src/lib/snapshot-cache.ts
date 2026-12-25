import type { Store } from './store.js';

/**
 * A shared snapshot of a public list's first page.
 *
 * Discover's two sections are the same for every caller (the only per-caller
 * parts are `isMine` and blocked authors, which the routes layer on afterwards),
 * so rebuilding them from Supabase for each device is avoidable work. The first
 * page of each default sort is stored once in the shared store and served until
 * it is `freshMs` old; after that exactly one request rebuilds it while the
 * others keep serving the old copy.
 *
 * Snapshots are deliberately short-lived - see `SNAPSHOT_FRESH_MS` - because
 * the lists carry counters and posts that should appear without much delay.
 */

/** How long a snapshot is served before it is rebuilt. */
export const SNAPSHOT_FRESH_MS = 5 * 60_000;

/** A snapshot nobody has read for this long is dropped by Redis. */
const SNAPSHOT_TTL_SECONDS = 60 * 60;

/**
 * One rebuild at a time across every instance. Long enough to cover a slow
 * Postgres query, short enough that a crashed rebuild isn't stuck for an hour.
 */
const REBUILD_LOCK_SECONDS = 60;

interface Snapshot<T> {
  value: T;
  fetchedAt: number;
}

export interface SnapshotOptions<T> {
  store: Store;
  /** Key in the shared store. One per list and sort. */
  key: string;
  /** Builds the value. Only called when the snapshot is missing or stale. */
  refresh: () => Promise<T>;
  /** Age at which the snapshot is rebuilt. Defaults to `SNAPSHOT_FRESH_MS`. */
  freshMs?: number;
  warn?: (message: string) => void;
}

/**
 * In-process singleflight table per store, coalescing concurrent cold-cache
 * misses (`!entry`) so a burst of readers triggers one rebuild instead of N.
 */
const inflightByStore = new WeakMap<Store, Map<string, Promise<unknown>>>();

function inflightFor(store: Store): Map<string, Promise<unknown>> {
  let map = inflightByStore.get(store);
  if (!map) {
    map = new Map();
    inflightByStore.set(store, map);
  }
  return map;
}

async function rebuild<T>(store: Store, key: string, refresh: () => Promise<T>): Promise<T> {
  try {
    const value = await refresh();
    await store.setJson(key, { value, fetchedAt: Date.now() } satisfies Snapshot<T>, SNAPSHOT_TTL_SECONDS);
    return value;
  } catch (err) {
    // Release the rebuild lock on failure so the next caller retries immediately.
    await store.del(`${key}:rebuild`);
    throw err;
  }
}

/**
 * Reads a snapshot, rebuilding it when stale or missing.
 *
 * When a stale snapshot exists, only the request that wins the rebuild lock
 * waits for the new value; everyone else gets the old one immediately. When no
 * snapshot exists yet, concurrent callers in the same process coalesce onto a
 * single in-flight rebuild instead of stampeding Postgres.
 */
export async function cachedSnapshot<T>({
  store,
  key,
  refresh,
  freshMs = SNAPSHOT_FRESH_MS,
  warn = console.warn,
}: SnapshotOptions<T>): Promise<T> {
  const entry = await store.getJson<Snapshot<T>>(key);
  if (entry && Date.now() - entry.fetchedAt < freshMs) return entry.value;

  if (!entry) {
    // Nothing to serve: coalesce concurrent cold callers in-process so they
    // share one rebuild rather than stampeding the database.
    const inflight = inflightFor(store);
    const existing = inflight.get(key) as Promise<T> | undefined;
    if (existing) return existing;

    const promise = (async () => {
      await store.setJsonIfAbsent(`${key}:rebuild`, Date.now(), REBUILD_LOCK_SECONDS);
      return rebuild(store, key, refresh);
    })();
    inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (inflight.get(key) === promise) inflight.delete(key);
    }
  }

  const canRebuild = await store.setJsonIfAbsent(`${key}:rebuild`, Date.now(), REBUILD_LOCK_SECONDS);
  if (!canRebuild) return entry.value;

  try {
    return await rebuild(store, key, refresh);
  } catch (err) {
    // Stale beats an error page; the lock is released so the next caller retries.
    warn(`[snapshot] ${key} rebuild failed, serving the previous copy: ${(err as Error).message}`);
    return entry.value;
  }
}

/**
 * Marks snapshots stale (`fetchedAt: 0`) without dropping their cached value,
 * keeping stale-while-revalidate active so a write doesn't trigger a cold-cache
 * stampede on the next burst of readers.
 */
export async function markSnapshotsStale(store: Store, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  const entries = store.mgetJson
    ? await store.mgetJson<Snapshot<unknown>>(keys)
    : await Promise.all(keys.map((key) => store.getJson<Snapshot<unknown>>(key)));
  const updates = keys
    .map((key, i) => {
      const entry = entries[i];
      return entry ? { key, value: { value: entry.value, fetchedAt: 0 } satisfies Snapshot<unknown>, ttlSeconds: SNAPSHOT_TTL_SECONDS } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
  await Promise.all([
    updates.length > 0 && store.msetJson
      ? store.msetJson(updates)
      : Promise.all(updates.map((u) => store.setJson(u.key, u.value, u.ttlSeconds))),
    ...keys.map((key) => store.del(`${key}:rebuild`)),
  ]);
}

/**
 * Soft-invalidates snapshots so the next reader rebuilds them while any
 * concurrent reader still receives the previous copy instead of stampeding.
 */
export async function invalidateSnapshots(store: Store, keys: string[]): Promise<void> {
  await markSnapshotsStale(store, keys);
}
