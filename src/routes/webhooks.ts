/**
 * `POST /webhooks/revenuecat` - the only writer of subscription state.
 *
 * RevenueCat calls this whenever a subscription starts, renews, is cancelled or
 * expires. It is the piece that makes a purchase mean something on the server:
 * without it the backend knows about redeemed codes and nothing else, and a
 * paying subscriber is metered at the free 30 extractions a month.
 *
 * Three things make this endpoint safe to expose to the internet:
 *
 *  1. **It authenticates.** RevenueCat sends a value we choose in its
 *     `Authorization` header; anything else is rejected 401, compared in constant
 *     time. Fails **closed** when `REVENUECAT_WEBHOOK_SECRET` is unset.
 *  2. **It is atomic and idempotent.** Every event id is inserted into
 *     `revenuecat_events` and applied to `subscriptions` in one Postgres
 *     transaction (`process_revenuecat_event`), so a transient DB error rolls
 *     back both and returns 500 for RevenueCat to retry instead of permanently
 *     dropping the purchase.
 *  3. **It ignores stale events.** Delivery is not ordered, so the subscription
 *     write only applies when `last_event_ms >= stored`.
 */

import { timingSafeEqual } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

import type { EventWrite, Supabase, SubscriptionWrite } from '../lib/supabase.js';

/** Path is exact-matched by the guardrail's exemption - keep the two in step. */
export const REVENUECAT_WEBHOOK_PATH = '/webhooks/revenuecat';

export interface WebhookOptions {
  supabase: Supabase;
  /** Value RevenueCat is configured to send in `Authorization`. Empty = disabled. */
  webhookSecret: string;
  /** Entitlement identifier that means Plus, exactly as spelled in the dashboard. */
  entitlementId: string;
}

/** The fields we read off a RevenueCat event. Everything else is logged, not used. */
interface RevenueCatEvent {
  id?: unknown;
  type?: unknown;
  app_user_id?: unknown;
  original_app_user_id?: unknown;
  entitlement_ids?: unknown;
  entitlement_id?: unknown;
  product_id?: unknown;
  period_type?: unknown;
  store?: unknown;
  expiration_at_ms?: unknown;
  event_timestamp_ms?: unknown;
  environment?: unknown;
}

function secretMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  const value = provided.replace(/^Bearer\s+/i, '');
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function supabaseUserId(event: RevenueCatEvent): string | null {
  for (const candidate of [event.app_user_id, event.original_app_user_id]) {
    const value = str(candidate);
    if (value && UUID.test(value)) return value;
  }
  return null;
}

function grantsPlus(event: RevenueCatEvent, entitlementId: string): boolean {
  const ids = Array.isArray(event.entitlement_ids)
    ? event.entitlement_ids.filter((id): id is string => typeof id === 'string')
    : [];
  const single = str(event.entitlement_id); // deprecated by RevenueCat, still sent
  return ids.includes(entitlementId) || single === entitlementId;
}

const REVOKING_TYPES = new Set(['EXPIRATION', 'SUBSCRIPTION_PAUSED', 'TRANSFER']);
const NON_RENEWING_TYPES = new Set(['CANCELLATION', 'EXPIRATION', 'SUBSCRIPTION_PAUSED']);

export function registerRevenueCatWebhook(app: FastifyInstance, options: WebhookOptions): void {
  const { supabase, webhookSecret, entitlementId } = options;

  app.post<{ Body: { event?: RevenueCatEvent } }>(REVENUECAT_WEBHOOK_PATH, async (request, reply) => {
    if (!webhookSecret) {
      request.log.error('revenuecat webhook: REVENUECAT_WEBHOOK_SECRET is unset, rejecting');
      return reply.status(401).send({ code: 'unauthorized' });
    }
    if (!secretMatches(request.headers.authorization, webhookSecret)) {
      request.log.warn({ ip: request.ip }, 'revenuecat webhook: bad authorization');
      return reply.status(401).send({ code: 'unauthorized' });
    }

    const event = request.body?.event;
    if (!event || typeof event !== 'object') {
      return reply.status(400).send({ code: 'bad_request' });
    }

    const id = str(event.id);
    const type = str(event.type) ?? 'UNKNOWN';
    const eventMs = num(event.event_timestamp_ms) ?? Date.now();
    if (!id) {
      request.log.warn({ type }, 'revenuecat webhook: event without an id');
      return reply.status(400).send({ code: 'bad_request' });
    }

    if (!supabase.canWrite) {
      request.log.error('revenuecat webhook: Supabase is not configured for writes');
      return reply.status(500).send({ code: 'not_configured' });
    }

    const eventWrite: EventWrite = {
      id,
      type,
      app_user_id: str(event.app_user_id),
      event_timestamp_ms: eventMs,
      payload: request.body,
    };

    // Determine whether this event modifies a subscription row before touching the DB,
    // so both the event log and the subscription write can commit in ONE atomic RPC.
    let skipReason: 'test_event' | 'other_entitlement' | 'anonymous_user' | null = null;
    let row: SubscriptionWrite | null = null;

    if (type === 'TEST') {
      skipReason = 'test_event';
    } else if (!grantsPlus(event, entitlementId)) {
      skipReason = 'other_entitlement';
    } else {
      const userId = supabaseUserId(event);
      if (!userId) {
        skipReason = 'anonymous_user';
      } else {
        const expirationMs = num(event.expiration_at_ms);
        const revoked = REVOKING_TYPES.has(type);
        const stillEntitled = !revoked && (expirationMs == null || expirationMs > Date.now());
        row = {
          user_id: userId,
          plan: stillEntitled ? 'plus' : 'free',
          entitlement_id: entitlementId,
          store: str(event.store),
          product_id: str(event.product_id),
          period_type: str(event.period_type),
          expires_at: expirationMs == null ? null : new Date(expirationMs).toISOString(),
          will_renew: stillEntitled && !NON_RENEWING_TYPES.has(type),
          last_event_ms: eventMs,
          last_event_type: type,
        };
      }
    }

    if (supabase.processRevenueCatEvent) {
      const outcome = await supabase.processRevenueCatEvent(eventWrite, row);
      if (outcome === 'duplicate') {
        request.log.info({ id, type }, 'revenuecat webhook: duplicate delivery ignored');
        return { status: 'duplicate' };
      }
      if (outcome === 'failed') {
        request.log.error({ id, type }, 'revenuecat webhook: database transaction failed');
        return reply.status(500).send({ code: 'store_failed' });
      }
      if (skipReason) {
        if (skipReason === 'other_entitlement') {
          request.log.info({ id, type }, 'revenuecat webhook: event is not for the Plus entitlement');
        } else if (skipReason === 'anonymous_user') {
          request.log.info(
            { id, type, appUserId: str(event.app_user_id) },
            'revenuecat webhook: no Supabase user on this event, entitlement not applied',
          );
        }
        return { status: 'ok', applied: false, reason: skipReason };
      }
      const applied = outcome === 'applied';
      request.log.info(
        { id, type, plan: row!.plan, applied },
        applied
          ? 'revenuecat webhook: subscription updated'
          : 'revenuecat webhook: superseded by a newer event, not applied',
      );
      return { status: 'ok', applied };
    }

    // Fallback path (e.g. unit-test mocks without processRevenueCatEvent):
    // Apply subscription before committing idempotency? In fallback mode we
    // check `applySubscription` outcome and return 500 on `'failed'` so
    // RevenueCat retries rather than silently dropping a purchase.
    const outcome = await supabase.recordEvent(eventWrite);
    if (outcome === 'duplicate') {
      request.log.info({ id, type }, 'revenuecat webhook: duplicate delivery ignored');
      return { status: 'duplicate' };
    }
    if (outcome === 'failed') {
      request.log.error({ id, type }, 'revenuecat webhook: could not record event');
      return reply.status(500).send({ code: 'store_failed' });
    }

    if (skipReason) {
      if (skipReason === 'other_entitlement') {
        request.log.info({ id, type }, 'revenuecat webhook: event is not for the Plus entitlement');
      } else if (skipReason === 'anonymous_user') {
        request.log.info(
          { id, type, appUserId: str(event.app_user_id) },
          'revenuecat webhook: no Supabase user on this event, entitlement not applied',
        );
      }
      return { status: 'ok', applied: false, reason: skipReason };
    }

    const applyOutcome = await supabase.applySubscription(row!);
    if (applyOutcome === 'failed') {
      request.log.error({ id, type, userId: row!.user_id }, 'revenuecat webhook: subscription write failed');
      return reply.status(500).send({ code: 'store_failed' });
    }
    if (applyOutcome === 'applied') {
      await supabase.invalidateEntitlement?.(row!.user_id);
    }

    const applied = applyOutcome === 'applied';
    request.log.info(
      { id, type, plan: row!.plan, applied },
      applied
        ? 'revenuecat webhook: subscription updated'
        : 'revenuecat webhook: superseded by a newer event, not applied',
    );
    return { status: 'ok', applied };
  });
}
