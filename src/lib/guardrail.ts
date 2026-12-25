import { timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { REVENUECAT_WEBHOOK_PATH } from '../routes/webhooks.js';
import { deviceIdOf } from './grants.js';
import { INTEGRITY_TOKEN_HEADER, type IntegrityChecker } from './integrity.js';
import type { Store } from './store.js';

/**
 * Lightweight, dependency-free protection for the routes that spend something on
 * our behalf - `/extract` and `/improve` (Apify/Gemini), plus `/image-search`
 * and `/nutrition`, which hold the Pexels and USDA keys the app used to ship in
 * its bundle:
 *
 *  1. Shared-secret header — the app sends `x-morsel-app-key`; requests without
 *     the matching value are rejected 401. (Baked into the app bundle, so not a
 *     true secret, but it stops trivial `curl` abuse.)
 *  2. Per-IP rate limit — fixed windows held in the shared store, split into
 *     heavy AI/scrape (`rl:ip:heavy:...`) and standard read/lookup (`rl:ip:...`)
 *     tiers so heavy routes get a tighter ceiling without starving normal reads.
 *  3. Play Integrity attestation on the AI routes, when configured - the check a
 *     script can't fake. Runs last so a flood is cut off by the rate limit
 *     before it spends the daily Google quota. Policy in `integrity.ts`.
 *
 * This runs as an `onRequest` hook, which fires *before* body parsing, so it can
 * only do URL-independent checks. The per-device monthly quota and the global
 * daily circuit breaker need the link to tell a metered Instagram/TikTok URL
 * from an unlimited web one, so they live in the extract route instead.
 */

const PROTECTED_PATHS = new Set([
  '/extract',
  '/improve',
  '/image-search',
  '/nutrition',
  '/nutrition/batch',
  // Redemption doesn't spend anything upstream, but an open /redeem is an open
  // invitation to walk the code space, and /entitlement would let anyone probe
  // whether a given device id holds Plus.
  '/redeem',
  '/entitlement',
  // Needs the caller's JWT anyway; the app key and rate limit keep it from
  // being a free oracle for testing stolen tokens.
  '/account',
]);

/**
 * Path prefixes protected exactly like `PROTECTED_PATHS`. The ideas board, the
 * recipe feed, Discover, grocery weights and Smart Planner have ids or subpaths
 * (`/community/posts/<uuid>/vote`, `/discover/items/<uuid>/save`,
 * `/planner/candidates`), so they are matched by prefix.
 */
const PROTECTED_PREFIXES = ['/community/', '/discover/', '/grocery/', '/planner/'];

function isProtected(path: string): boolean {
  return PROTECTED_PATHS.has(path) || PROTECTED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Heavy AI/scrape routes get their own tighter per-IP bucket so they can't be
 * flooded at the same rate as cheap read/lookup endpoints, and vice versa.
 */
const HEAVY_PATHS = new Set(['/extract', '/improve']);

/**
 * Paths that get the per-IP rate limit but **not** the app-key check, with the
 * multiplier applied to the normal ceiling.
 *
 * The RevenueCat webhook is called by RevenueCat's servers, which have no way to
 * send `x-morsel-app-key` - requiring it would simply break purchases. It is not
 * unprotected: it carries its own mandatory shared secret, checked inside the
 * route, and unlike this one that check fails *closed* (see `routes/webhooks.ts`).
 *
 * The rate limit still applies so the endpoint can't be flooded, but with a lot
 * of headroom: every event arrives from a handful of RevenueCat IPs, so they
 * share one bucket, and dropping a real purchase event to save a few requests
 * would be a bad trade even though RevenueCat retries.
 */
const RATE_LIMITED_ONLY_PATHS = new Map<string, number>([[REVENUECAT_WEBHOOK_PATH, 10]]);

const APP_KEY_HEADER = 'x-morsel-app-key';

/**
 * Routes that also check a Play Integrity token: the two that spend AI calls.
 * The app requests one token per call to these, so the free 10k/day Google
 * quota is spent where the money is, not on every board vote.
 */
const INTEGRITY_PATHS = new Set(['/extract', '/improve']);

/**
 * Constant-time secret comparison. `!==` leaks the length of the matching prefix
 * through response timing, which is enough to recover a secret byte by byte given
 * enough samples. Length is compared first (and unavoidably leaks) because
 * `timingSafeEqual` throws on mismatched buffer lengths.
 */
function secretMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface RateLimitOptions {
  /** Max requests allowed per IP within the window (standard tier). */
  max: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Optional override for heavy AI/scrape routes (`/extract`, `/improve`). */
  heavyMax?: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitOptions = { max: 30, windowMs: 60_000 };

/**
 * Builds an `onRequest` hook enforcing the shared secret + per-IP rate limit on
 * the protected paths, plus attestation on `INTEGRITY_PATHS` when `integrity`
 * is given. Other routes (e.g. `/health`) pass through untouched.
 */
export function createRequestGuard(
  appSharedSecret: string,
  store: Store,
  rateLimit: RateLimitOptions = DEFAULT_RATE_LIMIT,
  integrity?: IntegrityChecker,
) {
  const windowSeconds = Math.ceil(rateLimit.windowMs / 1000);
  const heavyCeiling = rateLimit.heavyMax ?? Math.max(1, Math.ceil(rateLimit.max / 2));

  async function rateLimited(
    ip: string,
    now: number,
    multiplier: number,
    heavy: boolean,
  ): Promise<boolean> {
    // Bucket by window start so each window gets its own self-expiring key.
    const windowStart = Math.floor(now / rateLimit.windowMs);
    const prefix = heavy ? 'rl:ip:heavy' : 'rl:ip';
    const ceiling = (heavy ? heavyCeiling : rateLimit.max) * multiplier;
    const count = await store.incrWithTtl(`${prefix}:${ip}:${windowStart}`, windowSeconds);
    return count > ceiling;
  }

  return async function guard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const path = request.url.split('?')[0];
    const rateLimitOnly = RATE_LIMITED_ONLY_PATHS.get(path);
    if (rateLimitOnly === undefined && !isProtected(path)) return;

    if (rateLimitOnly === undefined && appSharedSecret) {
      const provided = request.headers[APP_KEY_HEADER];
      if (!secretMatches(provided, appSharedSecret)) {
        await reply.status(401).send({ code: 'unauthorized', message: 'Invalid or missing app key.' });
        return;
      }
    }

    const heavy = HEAVY_PATHS.has(path);
    if (await rateLimited(request.ip, Date.now(), rateLimitOnly ?? 1, heavy)) {
      await reply
        .status(429)
        .send({ code: 'rate_limited', message: 'Too many requests. Please try again shortly.' });
      return;
    }

    if (integrity && INTEGRITY_PATHS.has(path)) {
      const raw = request.headers[INTEGRITY_TOKEN_HEADER];
      const token = typeof raw === 'string' && raw.length > 0 ? raw : undefined;
      const outcome = await integrity.check(token, path, deviceIdOf(request));
      if (outcome.kind === 'rejected') {
        request.log.warn({ path, reason: outcome.reason }, 'integrity check rejected request');
        await reply
          .status(403)
          .send({ code: 'integrity_failed', message: 'This copy of Morsel could not be verified.' });
        return;
      }
      if (outcome.kind === 'error') {
        request.log.warn({ path, reason: outcome.reason }, 'integrity check unavailable; failing open');
      }
    }
  };
}
