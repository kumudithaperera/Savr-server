/**
 * Supabase access for subscription state, over PostgREST with plain `fetch`.
 *
 * No client library, for the same reason `store.ts` talks to Upstash directly:
 * plain REST calls do not justify a dependency, and an injected `fetch` makes
 * the whole thing testable without a network.
 *
 * There are two very different callers here, and the difference is the security
 * model:
 *
 *  - **Reading** an entitlement uses the *caller's own JWT* plus the public anon
 *    key. Supabase verifies the signature and RLS scopes the result to that
 *    token's `auth.uid()`. Entitlement cache entries are keyed by verified
 *    `user_id` (`ent:uid:<userId>`) behind a short-lived token->userId cache
 *    (<=55m) so webhooks can invalidate a user's entitlement immediately and
 *    hourly JWT rotation doesn't create 24x dead keys per user per day.
 *  - **Writing** a subscription uses the service role key, which bypasses RLS.
 *    Only the RevenueCat webhook path does this.
 */

import { createHash } from 'node:crypto';

import type { Store } from './store.js';

export interface SupabaseConfig {
  /** Project URL, e.g. https://abcdefgh.supabase.co. Empty disables all of this. */
  url: string;
  /** Public anon key. Shipped in the app too; safe only because RLS is on. */
  anonKey: string;
  /** Service role key. Server-only, bypasses RLS. Empty disables writes. */
  serviceRoleKey: string;
}

/** The subset of `public.subscriptions` anything here actually reads. */
export interface SubscriptionRow {
  user_id: string;
  plan: 'free' | 'plus';
  /** ISO timestamp, or null for an entitlement with no expiry (lifetime/promo). */
  expires_at: string | null;
}

/** What the webhook writes. Field-by-field, never a spread of the event body. */
export interface SubscriptionWrite {
  user_id: string;
  plan: 'free' | 'plus';
  entitlement_id: string | null;
  store: string | null;
  product_id: string | null;
  period_type: string | null;
  expires_at: string | null;
  will_renew: boolean;
  last_event_ms: number;
  last_event_type: string;
}

export interface EventWrite {
  id: string;
  type: string;
  app_user_id: string | null;
  event_timestamp_ms: number;
  payload: unknown;
}

/** Outcome of deleting the caller's account. */
export type DeleteOutcome = 'deleted' | 'unauthorized' | 'failed';

/** Outcome of recording an event, so the route can answer RevenueCat correctly. */
export type RecordOutcome = 'recorded' | 'duplicate' | 'failed';

/** Outcome of applying a subscription row. Distinguishes superseded from DB failure. */
export type ApplyOutcome = 'applied' | 'superseded' | 'failed';

/** Outcome of the atomic single-transaction RevenueCat webhook RPC. */
export type ProcessEventOutcome = 'applied' | 'duplicate' | 'superseded' | 'failed';

export interface Supabase {
  /** False when the project isn't configured; every method then no-ops safely. */
  readonly configured: boolean;
  /** Whether writes are possible (needs the service role key on top of the URL). */
  readonly canWrite: boolean;
  /**
   * The caller's own subscription, resolved from their JWT. Returns null for no
   * token, an unverifiable token, or a user with no row.
   */
  subscriptionForToken(token: string): Promise<SubscriptionRow | null>;
  /** Append-only event log. `duplicate` means this delivery was already applied. */
  recordEvent(event: EventWrite): Promise<RecordOutcome>;
  /**
   * Applies a subscription state, only when `last_event_ms >= stored`.
   * Returns `'applied'`, `'superseded'` (a strictly newer event already won),
   * or `'failed'` (transient DB/network error - caller must return 500).
   */
  applySubscription(row: SubscriptionWrite): Promise<ApplyOutcome>;
  /**
   * Atomic single-transaction RPC (`process_revenuecat_event`) that records
   * the event and applies the subscription in one Postgres transaction, falling
   * back cleanly to `recordEvent` + `applySubscription` if the RPC is absent.
   */
  processRevenueCatEvent?(
    event: EventWrite,
    row: SubscriptionWrite | null,
  ): Promise<ProcessEventOutcome>;
  /** Invalidates the cached entitlement for `userId` (called by webhooks). */
  invalidateEntitlement?(userId: string): Promise<void>;
  /**
   * Deletes the account the caller's JWT belongs to. Supabase resolves the token
   * to a user first, so the id deleted is never one the caller chose. Their
   * `subscriptions` row and synced library rows go with it (`on delete
   * cascade`); their synced photos are removed first, since Storage doesn't
   * cascade.
   */
  deleteUserForToken(token: string): Promise<DeleteOutcome>;
  /**
   * The Supabase user id the caller's JWT belongs to, verified by Supabase Auth.
   * Null for no token, an invalid or expired one, or when Auth can't be
   * reached - callers treat null as "signed out", never as an error.
   */
  userIdForToken(token: string): Promise<string | null>;
}

type Fetch = typeof fetch;
type Warn = (message: string) => void;

const SUPABASE_TIMEOUT_MS = 8_000;

/**
 * How long a resolved entitlement is reused before asking Supabase again. Short,
 * because it delays a cancellation taking effect (if a webhook were delayed) -
 * and non-zero so every metered extraction doesn't pay a round trip to Supabase.
 */
const FRESH_TTL_SECONDS = 5 * 60;

/**
 * How long the same entry is *kept* so it can be served stale when Supabase is
 * unreachable. Keyed by `user_id`, so one key per active user instead of 24x
 * dead keys per day from rotating JWTs.
 */
const STALE_TTL_SECONDS = 24 * 60 * 60;

/**
 * Short-lived token->userId cache (<= 55m, matching Supabase's 1h JWT lifetime).
 * Keyed on a hash of the whole token so a forged JWT never hits a real user's key.
 */
const USER_TTL_SECONDS = 50 * 60;

/**
 * Seconds left on a JWT, read unverified. Only ever used to shorten a cache TTL;
 * Supabase still does the verifying.
 */
function secondsUntilExpiry(token: string): number {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { exp?: unknown };
    return typeof exp === 'number' ? Math.floor(exp - Date.now() / 1000) : Infinity;
  } catch {
    return Infinity;
  }
}

/** Max keys deleted per Supabase Storage DELETE request. */
const DELETE_CHUNK_SIZE = 100;
/** Safety cap on Storage list/delete rounds during account purge. */
const MAX_PURGE_ROUNDS = 200;

interface CachedEntitlement {
  row: SubscriptionRow | null;
  /** Epoch ms this was read from Supabase. */
  at: number;
}

/**
 * The private bucket the app syncs recipe photos into (supabase/006_sync.sql),
 * one folder per user id. Storage doesn't cascade from `auth.users`, so account
 * deletion empties the user's folder itself.
 */
export const SYNC_IMAGE_BUCKET = 'user-recipe-images';

/** Entitlement cache key per verified user id (invalidatable by webhooks). */
export function entitlementUserKey(userId: string): string {
  return `ent:uid:${userId}`;
}

/** Cache key for a token's verified user id. Whole-token hash prevents forgery. */
function userKey(token: string): string {
  return `auth:uid:${createHash('sha256').update(token).digest('hex').slice(0, 32)}`;
}

export function createSupabase(
  config: SupabaseConfig,
  store: Store,
  deps: { fetch?: Fetch; warn?: Warn } = {},
): Supabase {
  const doFetch = deps.fetch ?? fetch;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const base = config.url.replace(/\/$/, '');
  const configured = Boolean(base && config.anonKey);
  const canWrite = Boolean(base && config.serviceRoleKey);

  /** Headers for a service-role call. Never used on a path the app can reach. */
  const serviceHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
    apikey: config.serviceRoleKey,
    authorization: `Bearer ${config.serviceRoleKey}`,
    'content-type': 'application/json',
    ...extra,
  });

  /**
   * Removes every synced photo under the user's prefix, recursively descending
   * into any subfolder placeholder (`id === null`) and chunking deletes to 100
   * keys per call. Returns false if complete removal couldn't be confirmed.
   */
  async function purgeSyncedImages(userId: string): Promise<boolean> {
    const prefixes: string[] = [`${userId}/`];
    const seenPrefixes = new Set<string>(prefixes);
    let rounds = 0;

    while (prefixes.length > 0) {
      if (++rounds > MAX_PURGE_ROUNDS) {
        warn('supabase: synced image purge did not finish');
        return false;
      }

      const prefix = prefixes[0];
      const list = await doFetch(`${base}/storage/v1/object/list/${SYNC_IMAGE_BUCKET}`, {
        method: 'POST',
        headers: serviceHeaders(),
        body: JSON.stringify({ prefix, limit: 1000, offset: 0 }),
        signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
      });
      if (list.status === 400 || list.status === 404) return true;
      if (!list.ok) {
        warn(`supabase: synced image list failed (${list.status})`);
        return false;
      }

      const rawObjects = (await list.json()) as { name?: unknown; id?: unknown }[];
      const objects = Array.isArray(rawObjects) ? rawObjects : [];

      const filePaths: string[] = [];
      let queuedSubfolders = false;

      for (const obj of objects) {
        if (typeof obj?.name !== 'string' || obj.name.length === 0) continue;
        // Supabase Storage returns folder placeholders with `id: null`.
        if (obj.id === null) {
          const sub = `${prefix}${obj.name.replace(/\/+$/, '')}/`;
          if (!seenPrefixes.has(sub)) {
            seenPrefixes.add(sub);
            prefixes.push(sub);
            queuedSubfolders = true;
          }
        } else {
          filePaths.push(`${prefix}${obj.name}`);
        }
      }

      if (filePaths.length === 0) {
        // Nothing deletable at this prefix; move on to queued subfolders (if any).
        prefixes.shift();
        continue;
      }

      for (let i = 0; i < filePaths.length; i += DELETE_CHUNK_SIZE) {
        const chunk = filePaths.slice(i, i + DELETE_CHUNK_SIZE);
        const removed = await doFetch(`${base}/storage/v1/object/${SYNC_IMAGE_BUCKET}`, {
          method: 'DELETE',
          headers: serviceHeaders(),
          body: JSON.stringify({ prefixes: chunk }),
          signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
        });
        if (!removed.ok) {
          warn(`supabase: synced image delete failed (${removed.status})`);
          return false;
        }
      }

      // If this page had fewer than 1000 entries and no new subfolders were left
      // un-traversed at this prefix, we still re-list once only if we hit a full
      // page or only had files; to confirm emptiness we re-list when full or
      // when there were no subfolders, or shift if only subfolders remain.
      if (objects.length < 1000 && queuedSubfolders) {
        prefixes.shift();
      }
    }

    return true;
  }

  async function readFromSupabase(token: string): Promise<SubscriptionRow | null> {
    const url =
      `${base}/rest/v1/subscriptions` +
      `?select=user_id,plan,expires_at&limit=1`;

    const response = await doFetch(url, {
      headers: {
        apikey: config.anonKey,
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
    });

    // A rejected token says nothing about the subscription. Throwing keeps it
    // out of the per-user cache, which every device of this user shares.
    if (!response.ok) {
      throw new Error(`supabase read failed: ${response.status}`);
    }

    const rows = (await response.json()) as SubscriptionRow[];
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }

  async function resolveUserId(token: string): Promise<string | null> {
    if (!configured || !token) return null;
    const cached = await store.getJson<{ id: string | null }>(userKey(token));
    if (cached) return cached.id;
    try {
      const who = await doFetch(`${base}/auth/v1/user`, {
        headers: { apikey: config.anonKey, authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
      });
      if (who.status === 401 || who.status === 403) {
        await store.setJson(userKey(token), { id: null }, Math.min(FRESH_TTL_SECONDS, USER_TTL_SECONDS));
        return null;
      }
      if (!who.ok) {
        warn(`supabase: user lookup failed (${who.status})`);
        return null;
      }
      const user = (await who.json()) as { id?: unknown };
      const id = typeof user?.id === 'string' && user.id ? user.id : null;
      const ttl = Math.min(USER_TTL_SECONDS, secondsUntilExpiry(token));
      if (ttl > 0) await store.setJson(userKey(token), { id }, ttl);
      return id;
    } catch (error) {
      warn(`supabase: user lookup threw (${String(error)})`);
      return null;
    }
  }

  async function recordEvent(event: EventWrite): Promise<RecordOutcome> {
    if (!canWrite) return 'failed';
    try {
      const response = await doFetch(`${base}/rest/v1/revenuecat_events`, {
        method: 'POST',
        headers: serviceHeaders({ prefer: 'return=minimal' }),
        body: JSON.stringify({
          id: event.id,
          type: event.type,
          app_user_id: event.app_user_id,
          event_timestamp_ms: event.event_timestamp_ms,
          payload: event.payload,
        }),
        signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
      });

      if (response.status === 409) return 'duplicate';
      if (!response.ok) {
        warn(`supabase: event insert failed (${response.status})`);
        return 'failed';
      }
      return 'recorded';
    } catch (error) {
      warn(`supabase: event insert threw (${String(error)})`);
      return 'failed';
    }
  }

  async function applySubscription(row: SubscriptionWrite): Promise<ApplyOutcome> {
    if (!canWrite) return 'failed';

    const tryPatch = async (): Promise<'applied' | 'miss' | 'failed'> => {
      const patch = await doFetch(
        `${base}/rest/v1/subscriptions` +
          `?user_id=eq.${encodeURIComponent(row.user_id)}` +
          `&last_event_ms=lte.${row.last_event_ms}`,
        {
          method: 'PATCH',
          headers: serviceHeaders({ prefer: 'return=representation' }),
          body: JSON.stringify({ ...row, updated_at: new Date().toISOString() }),
          signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
        },
      );
      if (!patch.ok) {
        warn(`supabase: subscription patch failed (${patch.status})`);
        return 'failed';
      }
      const updated = (await patch.json()) as unknown[];
      return Array.isArray(updated) && updated.length > 0 ? 'applied' : 'miss';
    };

    try {
      const first = await tryPatch();
      if (first === 'failed') return 'failed';
      if (first === 'applied') {
        await store.del(entitlementUserKey(row.user_id));
        return 'applied';
      }

      const insert = await doFetch(`${base}/rest/v1/subscriptions`, {
        method: 'POST',
        headers: serviceHeaders({ prefer: 'return=minimal' }),
        body: JSON.stringify(row),
        signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
      });
      if (insert.status === 409) {
        // Retry PATCH once in case a concurrent older event inserted the row
        // between our first PATCH and this POST.
        const retry = await tryPatch();
        if (retry === 'failed') return 'failed';
        if (retry === 'applied') {
          await store.del(entitlementUserKey(row.user_id));
          return 'applied';
        }
        return 'superseded';
      }
      if (!insert.ok) {
        warn(`supabase: subscription insert failed (${insert.status})`);
        return 'failed';
      }
      await store.del(entitlementUserKey(row.user_id));
      return 'applied';
    } catch (error) {
      warn(`supabase: subscription write threw (${String(error)})`);
      return 'failed';
    }
  }

  return {
    configured,
    canWrite,

    async subscriptionForToken(token: string): Promise<SubscriptionRow | null> {
      if (!configured || !token) return null;

      const userId = await resolveUserId(token);
      if (!userId) return null;

      const key = entitlementUserKey(userId);
      const cached = await store.getJson<CachedEntitlement>(key);
      const now = Date.now();
      if (cached && now - cached.at < FRESH_TTL_SECONDS * 1000) return cached.row;

      try {
        const row = await readFromSupabase(token);
        await store.setJson(key, { row, at: now } satisfies CachedEntitlement, STALE_TTL_SECONDS);
        return row;
      } catch (error) {
        warn(`supabase: entitlement read failed, using cached value (${String(error)})`);
        return cached?.row ?? null;
      }
    },

    recordEvent,
    applySubscription,

    async processRevenueCatEvent(
      event: EventWrite,
      row: SubscriptionWrite | null,
    ): Promise<ProcessEventOutcome> {
      if (!canWrite) return 'failed';
      try {
        const response = await doFetch(`${base}/rest/v1/rpc/process_revenuecat_event`, {
          method: 'POST',
          headers: serviceHeaders(),
          body: JSON.stringify({
            p_event_id: event.id,
            p_event_type: event.type,
            p_app_user_id: event.app_user_id,
            p_payload: event.payload,
            p_user_id: row?.user_id ?? null,
            p_status: row?.plan ?? 'free',
            p_product_id: row?.product_id ?? null,
            p_store: row?.store ?? null,
            p_expires_at: row?.expires_at ?? null,
            p_last_event_ms: event.event_timestamp_ms,
            p_entitlement_id: row?.entitlement_id ?? null,
            p_period_type: row?.period_type ?? null,
            p_will_renew: row?.will_renew ?? false,
          }),
          signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
        });

        if (response.status === 404) {
          // Migration 008 not applied yet: fall back cleanly to 2-step write.
          const recorded = await recordEvent(event);
          if (recorded === 'duplicate') return 'duplicate';
          if (recorded === 'failed') return 'failed';
          if (!row) return 'applied';
          return applySubscription(row);
        }

        if (!response.ok) {
          const failure = (await response.json().catch(() => null)) as { code?: unknown } | null;
          // Foreign-key violation: the account was deleted. No retry can apply
          // it, so keep the audit row and acknowledge the event.
          if (failure?.code === '23503') {
            const recorded = await recordEvent(event);
            if (recorded === 'failed') return 'failed';
            return recorded === 'duplicate' ? 'duplicate' : 'superseded';
          }
          warn(`supabase: process_revenuecat_event RPC failed (${response.status})`);
          return 'failed';
        }

        const result = (await response.json()) as unknown;
        if (result === 'duplicate' || result === 'applied' || result === 'superseded') {
          if (result === 'applied' && row) {
            await store.del(entitlementUserKey(row.user_id));
          }
          return result;
        }
        warn(`supabase: unexpected process_revenuecat_event result: ${String(result)}`);
        return 'failed';
      } catch (error) {
        warn(`supabase: process_revenuecat_event threw (${String(error)})`);
        return 'failed';
      }
    },

    async invalidateEntitlement(userId: string): Promise<void> {
      await store.del(entitlementUserKey(userId));
    },

    userIdForToken: resolveUserId,

    async deleteUserForToken(token: string): Promise<DeleteOutcome> {
      if (!canWrite || !config.anonKey || !token) return 'failed';
      try {
        const who = await doFetch(`${base}/auth/v1/user`, {
          headers: { apikey: config.anonKey, authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
        });
        if (who.status === 401 || who.status === 403) return 'unauthorized';
        if (!who.ok) {
          warn(`supabase: user lookup failed (${who.status})`);
          return 'failed';
        }
        const user = (await who.json()) as { id?: unknown };
        if (typeof user?.id !== 'string' || !user.id) return 'unauthorized';

        if (!(await purgeSyncedImages(user.id))) return 'failed';

        const removed = await doFetch(
          `${base}/auth/v1/admin/users/${encodeURIComponent(user.id)}`,
          {
            method: 'DELETE',
            headers: serviceHeaders(),
            signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
          },
        );
        if (!removed.ok && removed.status !== 404) {
          warn(`supabase: user delete failed (${removed.status})`);
          return 'failed';
        }

        await store.del(entitlementUserKey(user.id));
        await store.setJson(userKey(token), { id: null }, USER_TTL_SECONDS);
        return 'deleted';
      } catch (error) {
        warn(`supabase: account delete threw (${String(error)})`);
        return 'failed';
      }
    },
  };
}
