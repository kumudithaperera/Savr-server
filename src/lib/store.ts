/**
 * Small key/value store for the guardrail counters and the extraction cache.
 *
 * Backed by Upstash Redis over its REST API (plain `fetch`, no client library)
 * so counters survive the cold starts and redeploys that are constant on a free
 * Render instance. When `UPSTASH_REDIS_REST_URL` is unset the store falls back
 * to an in-memory map, which keeps local dev and the test suite working with no
 * account and no network.
 *
 * Every method **fails open**: a store outage logs a warning and falls back to
 * the process-local map so counters, claims, and reads of fallback-recorded
 * state keep holding per instance through an outage instead of switching
 * quotas/lockouts off at once. The backstop against runaway spend is still the
 * vendor-side spend cap (Apify account limit, Gemini quota), which cannot fail
 * open. See `server/README.md`.
 */

export interface StoreEntry {
  key: string;
  value: unknown;
  ttlSeconds?: number;
}

export interface Store {
  /**
   * Which backend is in use. Surfaced on `/health` so a deploy can be checked
   * from outside: because every store call fails open, a missing or wrong
   * Upstash config otherwise looks identical to a healthy server that simply
   * isn't enforcing anything.
   */
  readonly kind: 'upstash' | 'memory';
  /**
   * Atomically increments `key` and returns the new count, setting `ttlSeconds`
   * on first write so the window/period expires on its own. If the store is
   * unreachable the count comes from a process-local fallback, so limits keep
   * holding per instance through an outage.
   */
  incrWithTtl(key: string, ttlSeconds: number): Promise<number>;
  /**
   * Atomically increments `key` by `by` and sets `ttlSeconds` on first write.
   * Implemented via `INCRBY` on Upstash so batch increments cost one round trip.
   */
  incrByWithTtl?(key: string, by: number, ttlSeconds: number): Promise<number>;
  /**
   * Atomically decrements `key`, clamped at 0 so a refund never drives a quota
   * counter negative.
   */
  decrClamped?(key: string): Promise<number>;
  /** Reads and parses a JSON value, or null when missing/unreadable. */
  getJson<T>(key: string): Promise<T | null>;
  /** Reads and parses multiple JSON values in a single batched round trip. */
  mgetJson?<T>(keys: string[]): Promise<(T | null)[]>;
  /**
   * Stores a JSON value, expiring after `ttlSeconds`. Omit the TTL for a value
   * that must outlive every window (redeem-code claims). Best-effort; failures
   * are swallowed.
   */
  setJson(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  /** Stores multiple JSON values in a single batched round trip. */
  msetJson?(entries: StoreEntry[]): Promise<void>;
  /**
   * Writes `value` only when `key` is absent, returning whether this caller won
   * the write. Backed by `SET ... NX`, so it is atomic: two devices redeeming
   * the same code in the same instant cannot both succeed, which a
   * read-then-write cannot guarantee.
   *
   * Fails **open** like everything else here, but onto the process-local
   * fallback rather than a blanket `true`: during an outage a code can still be
   * claimed once per instance, instead of any number of times.
   */
  setJsonIfAbsent(key: string, value: unknown, ttlSeconds?: number): Promise<boolean>;
  /**
   * Removes `key`, so the next reader rebuilds it. Best-effort like the rest:
   * a failure is swallowed and the value simply expires on its own TTL.
   */
  del(key: string): Promise<void>;
}

export interface StoreConfig {
  /** Upstash REST endpoint, e.g. https://eu1-xxx.upstash.io. Empty = in-memory. */
  upstashUrl: string;
  /** Upstash REST bearer token. */
  upstashToken: string;
}

type Warn = (message: string) => void;

// --- in-memory fallback ---------------------------------------------------

interface Entry {
  value: string;
  expiresAt: number;
}

/** Max keys held in the in-memory store before LRU eviction kicks in. */
export const MEMORY_STORE_MAX_ENTRIES = 10_000;
/** Minimum interval between full expiration sweeps. */
const SWEEP_INTERVAL_MS = 30_000;

/**
 * Process-local stand-in for Redis. Bounded by `MEMORY_STORE_MAX_ENTRIES` with
 * LRU eviction and throttled expiration sweeps so writes never pay O(N) on
 * every call and long-running processes can't leak.
 */
function createMemoryStore(maxEntries = MEMORY_STORE_MAX_ENTRIES): Store {
  const entries = new Map<string, Entry>();
  let lastSweepAt = 0;

  function touch(key: string, entry: Entry): void {
    // Re-insert so Map iteration order tracks recency (oldest first).
    entries.delete(key);
    entries.set(key, entry);
  }

  function evictIfNeeded(): void {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  function read(key: string, now: number): Entry | null {
    const entry = entries.get(key);
    if (!entry) return null;
    if (now >= entry.expiresAt) {
      entries.delete(key);
      return null;
    }
    touch(key, entry);
    return entry;
  }

  function sweep(now: number): void {
    if (entries.size < 1000) return;
    if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
    lastSweepAt = now;
    for (const [key, entry] of entries) {
      if (now >= entry.expiresAt) entries.delete(key);
    }
  }

  function write(key: string, entry: Entry, now: number): void {
    sweep(now);
    touch(key, entry);
    evictIfNeeded();
  }

  const store: Store = {
    kind: 'memory',
    async incrWithTtl(key, ttlSeconds) {
      return store.incrByWithTtl!(key, 1, ttlSeconds);
    },
    async incrByWithTtl(key, by, ttlSeconds) {
      const now = Date.now();
      const current = read(key, now);
      const next = (current ? Number(current.value) : 0) + by;
      write(
        key,
        {
          value: String(next),
          // Keep the original expiry once the key exists, matching EXPIRE ... NX.
          expiresAt: current ? current.expiresAt : now + ttlSeconds * 1000,
        },
        now,
      );
      return next;
    },
    async decrClamped(key) {
      const now = Date.now();
      const current = read(key, now);
      if (!current) return 0;
      const next = Math.max(0, Number(current.value) - 1);
      write(key, { value: String(next), expiresAt: current.expiresAt }, now);
      return next;
    },
    async getJson<T>(key: string) {
      const entry = read(key, Date.now());
      if (!entry) return null;
      try {
        return JSON.parse(entry.value) as T;
      } catch {
        return null;
      }
    },
    async mgetJson<T>(keys: string[]) {
      const now = Date.now();
      return keys.map((key) => {
        const entry = read(key, now);
        if (!entry) return null;
        try {
          return JSON.parse(entry.value) as T;
        } catch {
          return null;
        }
      });
    },
    async setJson(key, value, ttlSeconds) {
      const now = Date.now();
      write(
        key,
        {
          value: JSON.stringify(value),
          expiresAt: ttlSeconds == null ? Infinity : now + ttlSeconds * 1000,
        },
        now,
      );
    },
    async msetJson(list) {
      const now = Date.now();
      for (const { key, value, ttlSeconds } of list) {
        write(
          key,
          {
            value: JSON.stringify(value),
            expiresAt: ttlSeconds == null ? Infinity : now + ttlSeconds * 1000,
          },
          now,
        );
      }
    },
    async setJsonIfAbsent(key, value, ttlSeconds) {
      const now = Date.now();
      if (read(key, now) != null) return false;
      write(
        key,
        {
          value: JSON.stringify(value),
          expiresAt: ttlSeconds == null ? Infinity : now + ttlSeconds * 1000,
        },
        now,
      );
      return true;
    },
    async del(key) {
      entries.delete(key);
    },
  };

  return store;
}

// --- Upstash REST ---------------------------------------------------------

interface UpstashResult {
  result?: unknown;
  error?: string;
}

function parseJsonOrNull<T>(raw: unknown): T | null {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function createUpstashStore(config: StoreConfig, warn: Warn): Store {
  /** Where counters and claims land while Upstash is unreachable. */
  const fallback = createMemoryStore();
  const endpoint = config.upstashUrl.replace(/\/$/, '');
  const headers = {
    authorization: `Bearer ${config.upstashToken}`,
    'content-type': 'application/json',
  };

  /** Runs one or more Redis commands in a single round trip. */
  async function pipeline(commands: (string | number)[][]): Promise<UpstashResult[]> {
    const response = await fetch(`${endpoint}/pipeline`, {
      method: 'POST',
      headers,
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      throw new Error(`Upstash responded ${response.status}`);
    }
    return (await response.json()) as UpstashResult[];
  }

  const store: Store = {
    kind: 'upstash',
    async incrWithTtl(key, ttlSeconds) {
      return store.incrByWithTtl!(key, 1, ttlSeconds);
    },
    async incrByWithTtl(key, by, ttlSeconds) {
      try {
        // EXPIRE ... NX only sets the TTL when the key has none, so the window
        // expires a fixed time after the *first* increment rather than sliding.
        const cmd: (string | number)[] = by === 1 ? ['INCR', key] : ['INCRBY', key, by];
        const [incr, expire] = await pipeline([
          cmd,
          ['EXPIRE', key, ttlSeconds, 'NX'],
        ]);
        const count = Number(incr?.result);
        // NX needs Redis 6.2+ and isn't in Upstash's documented command list. If
        // it's rejected, fall back to a plain EXPIRE on the first increment only
        // — without this a rejected NX would leave the key with no TTL at all,
        // so counters would never reset and old windows would accumulate.
        if (expire?.error && count === by) {
          await pipeline([['EXPIRE', key, ttlSeconds]]);
        }
        return Number.isFinite(count) ? count : 0;
      } catch (err) {
        warn(`[store] INCR ${key} failed, counting in-process: ${(err as Error).message}`);
        return fallback.incrByWithTtl!(key, by, ttlSeconds);
      }
    },
    async decrClamped(key) {
      try {
        const [decr] = await pipeline([['DECR', key]]);
        const count = Number(decr?.result);
        if (!Number.isFinite(count)) return 0;
        if (count < 0) {
          await pipeline([['DEL', key]]);
          return 0;
        }
        return count;
      } catch (err) {
        warn(`[store] DECR ${key} failed, clamping in-process: ${(err as Error).message}`);
        return fallback.decrClamped!(key);
      }
    },
    async getJson<T>(key: string) {
      try {
        const [get] = await pipeline([['GET', key]]);
        return parseJsonOrNull<T>(get?.result);
      } catch (err) {
        warn(`[store] GET ${key} failed, checking in-process fallback: ${(err as Error).message}`);
        return fallback.getJson<T>(key);
      }
    },
    async mgetJson<T>(keys: string[]) {
      if (keys.length === 0) return [];
      try {
        const [mget] = await pipeline([['MGET', ...keys]]);
        if (!Array.isArray(mget?.result)) return keys.map(() => null);
        return mget.result.map((raw) => parseJsonOrNull<T>(raw));
      } catch (err) {
        warn(`[store] MGET (${keys.length} keys) failed, checking in-process fallback: ${(err as Error).message}`);
        return fallback.mgetJson!<T>(keys);
      }
    },
    async setJson(key, value, ttlSeconds) {
      try {
        const command: (string | number)[] = ['SET', key, JSON.stringify(value)];
        if (ttlSeconds != null) command.push('EX', ttlSeconds);
        await pipeline([command]);
      } catch (err) {
        warn(`[store] SET ${key} failed, continuing without caching: ${(err as Error).message}`);
      }
    },
    async msetJson(list) {
      if (list.length === 0) return;
      try {
        const commands = list.map(({ key, value, ttlSeconds }) => {
          const command: (string | number)[] = ['SET', key, JSON.stringify(value)];
          if (ttlSeconds != null) command.push('EX', ttlSeconds);
          return command;
        });
        await pipeline(commands);
      } catch (err) {
        warn(`[store] MSET (${list.length} keys) failed, continuing without caching: ${(err as Error).message}`);
      }
    },
    async setJsonIfAbsent(key, value, ttlSeconds) {
      try {
        const command: (string | number)[] = ['SET', key, JSON.stringify(value), 'NX'];
        if (ttlSeconds != null) command.push('EX', ttlSeconds);
        const [set] = await pipeline([command]);
        if (set?.error) throw new Error(set.error);
        // NX returns the string "OK" on a write and a null result when the key
        // already existed.
        return set?.result != null;
      } catch (err) {
        warn(`[store] SET NX ${key} failed, claiming in-process: ${(err as Error).message}`);
        return fallback.setJsonIfAbsent(key, value, ttlSeconds);
      }
    },
    async del(key) {
      try {
        await pipeline([['DEL', key]]);
      } catch (err) {
        warn(`[store] DEL ${key} failed, leaving the value to expire: ${(err as Error).message}`);
      }
    },
  };

  return store;
}

/**
 * Builds the store for the current environment: Upstash when configured,
 * otherwise an in-memory map (local dev and tests).
 */
export function createStore(config: StoreConfig, warn: Warn = console.warn): Store {
  if (!config.upstashUrl || !config.upstashToken) {
    return createMemoryStore();
  }
  return createUpstashStore(config, warn);
}
