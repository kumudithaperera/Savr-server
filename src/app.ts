import Fastify, { type FastifyInstance } from 'fastify';

import type { InstagramScraper } from './services/apify.js';
import type { DeepSeekRecipeParser } from './services/deepseek.js';
import type { RecipeParser } from './services/gemini.js';
import type { VideoRecipeParser } from './services/gemini-video.js';
import type { PhotoSearch } from './services/images.js';
import type { FoodProfiler } from './services/food-profiles.js';
import type { RecipeImprover } from './services/improve.js';
import type { SearchOptions, SourcedNutrition } from './services/nutrition.js';
import type { ContentModerator } from './services/moderation.js';
import type { TikTokScraper } from './services/tiktok.js';
import type { WebScraper } from './services/web.js';
import { HttpError } from './lib/errors.js';
import { createRequestGuard, DEFAULT_RATE_LIMIT, type RateLimitOptions } from './lib/guardrail.js';
import type { IntegrityChecker } from './lib/integrity.js';
import { createStore, type Store } from './lib/store.js';
import { createUnconfiguredCommunityDb, type CommunityDb } from './lib/community-db.js';
import { createUnconfiguredDiscoverDb, type DiscoverDb } from './lib/discover-db.js';
import { createDiscoverIndexer } from './lib/discover-indexer.js';
import { createUnconfiguredRecipeFeedDb, type RecipeFeedDb } from './lib/recipe-feed-db.js';
import { createPassthroughRehoster, type ImageRehoster } from './services/rehost.js';
import { createSupabase, type Supabase } from './lib/supabase.js';
import { registerAccountRoute } from './routes/account.js';
import { AI_CALLS, AI_SAVES, aiStatsKey } from './lib/ai-stats.js';
import { withModerationCache } from './services/moderation.js';
import { registerCommunityRoutes } from './routes/community.js';
import { registerDiscoverRoutes } from './routes/discover.js';
import { registerGroceryRoutes } from './routes/grocery.js';
import { registerRecipeFeedRoutes } from './routes/recipe-feed.js';
import { registerExtractRoute, statsKey, fallbackStatsKey, deepseekStatsKey, type ExtractLimits } from './routes/extract.js';
import { registerImageSearchRoute } from './routes/images.js';
import { registerImproveRoute } from './routes/improve.js';
import { registerNutritionRoute } from './routes/nutrition.js';
import { registerPlannerRoutes } from './routes/planner.js';
import { registerRedeemRoute, type RedeemOptions } from './routes/redeem.js';
import { registerRevenueCatWebhook } from './routes/webhooks.js';

/** Limits with the same defaults as `config.ts`, so tests need not supply them. */
const DEFAULT_LIMITS: ExtractLimits = {
  monthlyDeviceExtractionLimit: 30,
  plusDeviceExtractionLimit: 200,
  globalDailyExtractionLimit: 50,
  extractCacheTtlDays: 365,
};

/** Same, for the `/improve` daily ceiling. See `config.ts` for the sizing. */
const DEFAULT_GLOBAL_DAILY_IMPROVE_LIMIT = 150;

/** No codes issued by default, so tests can't accidentally redeem one. */
const DEFAULT_REDEEM: RedeemOptions = { plusRedeemCodes: [], plusGrantDays: 0 };

export interface AppDeps {
  instagramScraper: InstagramScraper;
  tiktokScraper: TikTokScraper;
  webScraper: WebScraper;
  /** Level 2: Gemini text parser, used when DeepSeek is unavailable or insufficient. */
  parser: RecipeParser;
  /** Level 1: DeepSeek text parser - cheap, tried first to hold down Gemini usage. */
  deepseekParser?: DeepSeekRecipeParser;
  /** Level 3: Video-understanding recipe parser for multimodal fallback. */
  videoParser?: VideoRecipeParser;
  /** Whether video fallback is enabled. Default: true if videoParser is provided. */
  videoFallbackEnabled?: boolean;
  improver: RecipeImprover;
  /** Backs `/image-search`, holding the Pexels key the app used to ship. */
  photoSearch: PhotoSearch;
  /** Backs `/nutrition`, holding the USDA key the app used to ship. */
  nutrition: {
    search(query: string, options?: SearchOptions): Promise<SourcedNutrition | null>;
  };
  /** Shared secret guarding the expensive routes; empty disables the check (dev). */
  appSharedSecret: string;
  /** Play Integrity attestation on `/extract` and `/improve`. Omitted = off (dev, tests). */
  integrity?: IntegrityChecker;
  /**
   * Counter/cache backend. Omitted in tests, where each app gets its own
   * in-memory store so state can't leak between cases.
   */
  store?: Store;
  limits?: ExtractLimits;
  /**
   * Service-wide AI improvements per day (`/improve`). Separate from the
   * extraction ceiling in `limits` - see `routes/improve.ts` for why the two
   * budgets are not pooled.
   */
  globalDailyImproveLimit?: number;
  /** Per-install AI improvements per day (`/improve`). */
  deviceDailyImproveLimit?: number;
  /** Issued Plus codes + grant lifetime. Omitted = redemption disabled. */
  redeem?: RedeemOptions;
  rateLimit?: RateLimitOptions;
  /**
   * Subscription state. Omitted in tests and in local dev without a Supabase
   * project: entitlements then come from redeem codes alone, which is exactly
   * how the server behaved before subscriptions existed.
   */
  supabase?: Supabase;
  /** Secret RevenueCat sends in `Authorization`. Empty = the webhook rejects all. */
  revenueCatWebhookSecret?: string;
  /** Entitlement id meaning Plus, as spelled in the RevenueCat dashboard. */
  revenueCatEntitlementId?: string;
  /**
   * Storage for the ideas board. Omitted = unconfigured, and every
   * `/community/` route answers 503 rather than accepting posts into nowhere.
   */
  communityDb?: CommunityDb;
  /** AI pre-check for board posts/comments. Omitted = local checks only. */
  moderator?: ContentModerator;
  /** Backs `/grocery/profiles`. Omitted = the app keeps its built-in food weights. */
  foodProfiler?: FoodProfiler;
  /** Server-only pepper for board author hashes. See `routes/community.ts`. */
  communityHashPepper?: string;
  /** Discover's search index. Omitted = unconfigured (503, and nothing is indexed). */
  discoverDb?: DiscoverDb;
  /** Community recipe feed storage. Omitted = unconfigured (503). */
  recipeFeedDb?: RecipeFeedDb;
  /** Copies expiring CDN photos to our bucket. Omitted = URLs kept as-is. */
  rehoster?: ImageRehoster;
  /** How often to tag Discover rows written before rule tagging. Omitted = never. */
  discoverSweepMs?: number;
}

/**
 * Builds the Fastify app with routes and a central error handler.
 * Dependencies are injected so the app can be tested with fakes.
 */
export function buildApp(deps: AppDeps): FastifyInstance {
  // `trustProxy` makes `request.ip` read X-Forwarded-For. Without it every user
  // behind Render's edge shares one rate-limit bucket.
  const app = Fastify({
    logger: true,
    trustProxy: true,
    // No `connectionTimeout`: it is a socket *inactivity* timeout, so it would cut
    // off any extraction that takes longer than it while we wait on a model.
    requestTimeout: 120_000,
    keepAliveTimeout: 65_000,
  });

  const store = deps.store ?? createStore({ upstashUrl: '', upstashToken: '' });
  const limits = deps.limits ?? DEFAULT_LIMITS;
  // Unconfigured by default: every method no-ops, so an app built without a
  // Supabase project behaves exactly as it did before subscriptions existed.
  const supabase =
    deps.supabase ??
    createSupabase({ url: '', anonKey: '', serviceRoleKey: '' }, store);

  // Shared-secret + per-IP rate limit on the expensive routes (see guardrail.ts).
  app.addHook(
    'onRequest',
    createRequestGuard(deps.appSharedSecret, store, deps.rateLimit ?? DEFAULT_RATE_LIMIT, deps.integrity),
  );

  // `store` reports which backend is active, so a deploy can be verified from
  // outside: store calls fail open, so a misconfigured Upstash otherwise looks
  // exactly like a healthy server that happens to enforce nothing. Absent field
  // = an older build is still running. No credentials are exposed.
  //
  // `appKey` says whether the shared-secret guard is configured. It is strictly
  // a boolean - never the value, a prefix, a length or a hash - because /health
  // is public. It tells a missing APP_SHARED_SECRET apart from a mismatched one.
  // `playIntegrity` is the same kind of boolean, for the attestation key.
  //
  // `cache` is this month's hit rate. On the free Apify tier that number decides
  // how far $5 stretches: every hit is an extraction nobody paid for.
  // Cache `/health` in memory for 30s on Upstash so fleet launch pings don't
  // fan out into millions of Redis calls. Bypassed on the in-memory store so
  // tests and local dev observe counter changes immediately.
  const HEALTH_CACHE_MS = 30_000;
  let cachedHealth: { body: Record<string, unknown>; at: number } | null = null;

  app.get('/health', async () => {
    const nowMs = Date.now();
    if (store.kind !== 'memory' && cachedHealth && nowMs - cachedHealth.at < HEALTH_CACHE_MS) {
      return cachedHealth.body;
    }

    const now = new Date(nowMs);
    const statKeys = [
      statsKey('hit', now),
      statsKey('miss', now),
      deepseekStatsKey('triggered', now),
      deepseekStatsKey('success', now),
      deepseekStatsKey('insufficient', now),
      deepseekStatsKey('failed', now),
      fallbackStatsKey('triggered', now),
      fallbackStatsKey('success', now),
      fallbackStatsKey('failed', now),
      ...AI_CALLS.map((name) => aiStatsKey(name, now)),
      ...AI_SAVES.map((name) => aiStatsKey(name, now)),
    ];
    const values = store.mgetJson
      ? await store.mgetJson<number>(statKeys)
      : await Promise.all(statKeys.map((key) => store.getJson<number>(key)));

    const hit = values[0] ?? 0;
    const miss = values[1] ?? 0;
    const total = hit + miss;

    const deepseekTriggered = values[2] ?? 0;
    const deepseekSuccess = values[3] ?? 0;
    const deepseekInsufficient = values[4] ?? 0;
    const deepseekFailed = values[5] ?? 0;

    const videoTriggered = values[6] ?? 0;
    const videoSuccess = values[7] ?? 0;
    const videoFailed = values[8] ?? 0;

    const aiOffset = 9;
    const calls: Record<string, number> = {};
    for (let i = 0; i < AI_CALLS.length; i++) {
      calls[AI_CALLS[i]] = values[aiOffset + i] ?? 0;
    }
    const saved: Record<string, number> = {};
    for (let i = 0; i < AI_SAVES.length; i++) {
      saved[AI_SAVES[i]] = values[aiOffset + AI_CALLS.length + i] ?? 0;
    }

    const body = {
      status: 'ok',
      store: store.kind,
      appKey: Boolean(deps.appSharedSecret),
      playIntegrity: Boolean(deps.integrity),
      cache: {
        month: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`,
        hits: hit,
        misses: miss,
        hitRate: total === 0 ? null : Math.round((hit / total) * 100) / 100,
      },
      // Every model request this month, and every one a cache or rule saved.
      ai: { calls, saved },
      deepseek: {
        enabled: Boolean(deps.deepseekParser),
        triggered: deepseekTriggered,
        success: deepseekSuccess,
        insufficient: deepseekInsufficient,
        failed: deepseekFailed,
        successRate: deepseekTriggered === 0 ? null : Math.round((deepseekSuccess / deepseekTriggered) * 100) / 100,
      },
      videoFallback: {
        enabled: deps.videoFallbackEnabled ?? Boolean(deps.videoParser),
        triggered: videoTriggered,
        success: videoSuccess,
        failed: videoFailed,
        successRate: videoTriggered === 0 ? null : Math.round((videoSuccess / videoTriggered) * 100) / 100,
      },
    };

    if (store.kind !== 'memory') {
      cachedHealth = { body, at: nowMs };
    }
    return body;
  });

  const discoverDb = deps.discoverDb ?? createUnconfiguredDiscoverDb();
  // Allowed verdicts are remembered, so the same text is never judged twice.
  const moderator = deps.moderator ? withModerationCache(deps.moderator, store) : undefined;
  const communityDb = deps.communityDb ?? createUnconfiguredCommunityDb();
  const rehoster = deps.rehoster ?? createPassthroughRehoster();
  const indexer = createDiscoverIndexer({ store, db: discoverDb, rehoster });
  const recipeFeedDb = deps.recipeFeedDb ?? createUnconfiguredRecipeFeedDb();
  // Tags rows indexed before tagging moved to rules (or backfilled). Rules
  // only, no model calls. Production only - tests never pass an interval.
  if (deps.discoverSweepMs) {
    let sweeping = false;
    const timer = setInterval(async () => {
      if (sweeping) return;
      sweeping = true;
      try {
        const won = await store.setJsonIfAbsent('lock:discover:sweep', Date.now(), 900);
        if (!won) return;
        await indexer.sweep(100, app.log);
      } finally {
        sweeping = false;
      }
    }, deps.discoverSweepMs);
    // Don't hold the process open for it (Node's Timeout; typed loosely so
    // the app's DOM-typed tsc pass over this file agrees).
    (timer as { unref?: () => void }).unref?.();
    app.addHook('onClose', async () => clearInterval(timer));
  }

  registerExtractRoute(app, { ...deps, store, limits, supabase, indexer });
  registerImproveRoute(app, {
    ...deps,
    store,
    globalDailyImproveLimit: deps.globalDailyImproveLimit ?? DEFAULT_GLOBAL_DAILY_IMPROVE_LIMIT,
  });
  registerImageSearchRoute(app, { ...deps, store });
  registerNutritionRoute(app, { ...deps, store });
  registerRedeemRoute(app, { store, supabase, redeem: deps.redeem ?? DEFAULT_REDEEM });
  registerAccountRoute(app, { supabase });
  registerCommunityRoutes(app, {
    db: communityDb,
    store,
    hashPepper: deps.communityHashPepper ?? '',
    supabase,
  });
  registerDiscoverRoutes(app, {
    db: discoverDb,
    communityDb,
    store,
    hashPepper: deps.communityHashPepper ?? '',
  });
  registerRecipeFeedRoutes(app, {
    store,
    db: recipeFeedDb,
    communityDb,
    discoverDb,
    moderator,
    rehoster,
    hashPepper: deps.communityHashPepper ?? '',
    supabase,
  });
  registerPlannerRoutes(app, {
    discoverDb,
    recipeFeedDb,
    communityDb,
    store,
    hashPepper: deps.communityHashPepper ?? '',
    supabase,
  });
  registerGroceryRoutes(app, { store, foodProfiler: deps.foodProfiler });
  registerRevenueCatWebhook(app, {
    supabase,
    webhookSecret: deps.revenueCatWebhookSecret ?? '',
    entitlementId: deps.revenueCatEntitlementId ?? 'Morsel Plus',
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.status(error.statusCode).send({ code: error.code, message: error.message });
    }
    app.log.error(error);
    return reply.status(500).send({ code: 'internal_error', message: 'Something went wrong.' });
  });

  return app;
}
