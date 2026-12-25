import { createHash } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

import type { InstagramScraper } from '../services/apify.js';
import type { DeepSeekRecipeParser, DeepSeekResult } from '../services/deepseek.js';
import type { RecipeParser } from '../services/gemini.js';
import type { VideoRecipeParser } from '../services/gemini-video.js';
import type { TikTokScraper } from '../services/tiktok.js';
import type { WebScraper } from '../services/web.js';
import { negativeExtractKey } from '../lib/ai-cache.js';
import { countAi } from '../lib/ai-stats.js';
import { captionFingerprint } from '../lib/caption-fingerprint.js';
import { assessCaption, assessCompleteness } from '../lib/completeness.js';
import { facetsFromParsed } from '../lib/facet-rules.js';
import { resolveEntitlement } from '../lib/entitlement.js';
import { HttpError, atCapacity, quotaExceeded, unprocessable, rateLimited } from '../lib/errors.js';
import { deviceIdOf } from '../lib/grants.js';
import { mergeRecipes } from '../lib/merge.js';
import { normalizeRecipe } from '../lib/normalize.js';
import { DAY_TTL_SECONDS, MONTH_TTL_SECONDS, dayKey, monthKey } from '../lib/period.js';
import type { DiscoverIndexer } from '../lib/discover-indexer.js';
import type { Store } from '../lib/store.js';
import type { Supabase } from '../lib/supabase.js';
import type { ExtractedRecipe, ParsedRecipe, ScrapedPost } from '../lib/types.js';
import { validateExtractedRecipe } from '../lib/validate.js';
import {
  assertExtractableUrl,
  assertHttpUrl,
  cacheKeyFromShortcode,
  canonicalCacheKey,
  detectPlatform,
} from '../lib/url.js';

/** Limits applied to metered (AI) extractions. Web & blog links skip device quota. */
export interface ExtractLimits {
  monthlyDeviceExtractionLimit: number;
  /** Applied instead of the above when the install holds a Plus grant. */
  plusDeviceExtractionLimit: number;
  globalDailyExtractionLimit: number;
  extractCacheTtlDays: number;
  /** Daily service-wide LLM cap for non-JSON-LD web pages. Defaults to 500. */
  globalDailyWebLlmLimit?: number;
  deviceDailyWebLlmLimit?: number;
}

const DEFAULT_GLOBAL_DAILY_WEB_LLM_LIMIT = 500;
/** Keeps one install from spending the whole shared web-parsing budget. */
const DEFAULT_DEVICE_DAILY_WEB_LLM_LIMIT = 25;
const INDEX_MAX_CONCURRENT = 4;
const INDEX_MAX_QUEUED = 100;

interface ExtractDeps {
  instagramScraper: InstagramScraper;
  tiktokScraper: TikTokScraper;
  webScraper: WebScraper;
  /** Level 2: Gemini text parser, used when DeepSeek is unavailable or insufficient. */
  parser: RecipeParser;
  /** Level 1: DeepSeek text parser - cheap, tried first to hold down Gemini usage. */
  deepseekParser?: DeepSeekRecipeParser;
  /** Level 3: Video-understanding parser for multimodal fallback. */
  videoParser?: VideoRecipeParser;
  /** Whether video fallback is enabled. Default: true if videoParser is provided. */
  videoFallbackEnabled?: boolean;
  store: Store;
  limits: ExtractLimits;
  /** Subscription lookup behind the cap; unconfigured = redeem codes only. */
  supabase: Supabase;
  /** Copies each fresh extraction into Discover's search index. Absent = off. */
  indexer?: DiscoverIndexer;
}

/** Picks the scraper for a link's origin. */
function scraperFor(
  platform: ReturnType<typeof detectPlatform>,
  deps: ExtractDeps,
) {
  if (platform === 'instagram') return deps.instagramScraper;
  if (platform === 'tiktok') return deps.tiktokScraper;
  return deps.webScraper;
}

/**
 * Whether this link costs us an AI extraction. Instagram/TikTok need a paid
 * scrape plus heavy Gemini parsing; web & blog pages are cheap and unlimited on
 * every plan. Mirrors `isMeteredExtractionUrl` in the app so the two tallies
 * agree (`Morsel/lib/recipes/url.ts`).
 */
function isMetered(platform: ReturnType<typeof detectPlatform>): boolean {
  return platform === 'instagram' || platform === 'tiktok';
}

/**
 * Extraction-output version, mixed into every cache key.
 *
 * Entries live for a year (`extractCacheTtlDays`), so without this a change to
 * the Gemini prompt or to normalization would be invisible for every post that
 * had already been extracted - the old output keeps being served until the TTL
 * runs out. **Bump this whenever the prompt or normalization changes.** Old
 * entries are simply orphaned and expire on their own.
 *
 * v2: prompt now preserves the source language and original ingredient names,
 * and refuses to invent a recipe (`isRecipe`), so v1 entries include both
 * silently-translated recipes and hallucinated ones.
 */
const EXTRACT_VERSION = 'v2';

/**
 * Cache key for a canonical post identity (see `canonicalCacheKey`). Hashed to
 * keep keys short and opaque.
 */
export function cacheKey(canonical: string): string {
  const versioned = `${EXTRACT_VERSION}:${canonical}`;
  return `cache:extract:${createHash('sha256').update(versioned).digest('hex')}`;
}

/**
 * Points a caption fingerprint (`lib/caption-fingerprint.ts`) at the canonical
 * post that was extracted for it, so the same caption reached through another
 * link reuses that result. Versioned with the extraction output it points to.
 */
export function captionCacheKey(fingerprint: string): string {
  return `cache:caption:${EXTRACT_VERSION}:${fingerprint}`;
}

/** Monthly count of extractions served from a caption match. */
export const captionHitStatsKey = (now: Date) => `stats:caption-hit:${monthKey(now)}`;

/**
 * How long a link that held no recipe keeps failing fast. Short, because a
 * creator can still edit a caption to add the recipe.
 */
const NEGATIVE_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Monthly cache hit/miss counters, so the cache's payoff is measurable. */
const STATS_TTL_SECONDS = 60 * 24 * 60 * 60;
export const statsKey = (kind: 'hit' | 'miss', now: Date) =>
  `stats:${kind}:${monthKey(now)}`;

/** Monthly video fallback counters for tracking usage and success rate. */
export const fallbackStatsKey = (kind: 'triggered' | 'success' | 'failed', now: Date) =>
  `stats:fallback:${kind}:${monthKey(now)}`;

/** Monthly DeepSeek (Level 1) counters for tracking usage and success rate. */
export const deepseekStatsKey = (kind: 'triggered' | 'success' | 'insufficient' | 'failed', now: Date) =>
  `stats:deepseek:${kind}:${monthKey(now)}`;

async function refundQuota(store: Store, key: string): Promise<void> {
  try {
    if (store.decrClamped) {
      await store.decrClamped(key);
    }
  } catch {
    // Best-effort refund
  }
}

/**
 * Level 1: Attempts DeepSeek text-based extraction - tried first since it's
 * the cheapest of the three levels. Returns the result with a sufficiency
 * assessment, or null if DeepSeek is unavailable.
 */
async function tryDeepSeekExtraction(
  deps: ExtractDeps,
  scraped: ScrapedPost,
  primaryParsed: ParsedRecipe | null,
  request: { log: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void } },
  now: Date,
  store: Store,
): Promise<DeepSeekResult | null> {
  if (!deps.deepseekParser) {
    return null;
  }

  // Only call DeepSeek if there's meaningful text to analyze
  if (!scraped.caption.trim()) {
    request.log.info({}, 'DeepSeek skipped: no text available');
    return null;
  }

  await store.incrWithTtl(deepseekStatsKey('triggered', now), STATS_TTL_SECONDS);
  await countAi(store, 'deepseek');
  request.log.info({}, 'triggering DeepSeek text extraction (Level 1)');

  try {
    const result = await deps.deepseekParser.parseText(
      scraped.caption,
      primaryParsed ?? undefined,
    );

    if (result.recipe.isRecipe === false) {
      request.log.info({}, 'DeepSeek: text does not contain a recipe');
      await store.incrWithTtl(deepseekStatsKey('insufficient', now), STATS_TTL_SECONDS);
      return result;
    }

    if (result.sufficient) {
      await store.incrWithTtl(deepseekStatsKey('success', now), STATS_TTL_SECONDS);
      request.log.info(
        {
          confidence: result.confidence,
          ingredientCount: result.recipe.ingredients.length,
          stepCount: result.recipe.steps.length,
        },
        'DeepSeek extraction sufficient',
      );
    } else {
      await store.incrWithTtl(deepseekStatsKey('insufficient', now), STATS_TTL_SECONDS);
      request.log.info(
        {
          confidence: result.confidence,
          missing: result.missing,
        },
        'DeepSeek extraction insufficient, may need video fallback',
      );
    }

    return result;
  } catch (err) {
    request.log.warn(
      { error: (err as Error).message },
      'DeepSeek extraction failed',
    );
    await store.incrWithTtl(deepseekStatsKey('failed', now), STATS_TTL_SECONDS);
    return null;
  }
}

/**
 * Level 3: Attempts video fallback extraction when text-based extraction is insufficient.
 * Returns null if video fallback is disabled, unavailable, or fails.
 */
async function tryVideoFallback(
  deps: ExtractDeps,
  scraped: ScrapedPost,
  primaryParsed: ParsedRecipe | null,
  request: { log: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void } },
  now: Date,
  store: Store,
): Promise<ParsedRecipe | null> {
  const videoFallbackEnabled = deps.videoFallbackEnabled ?? Boolean(deps.videoParser);

  if (!videoFallbackEnabled || !deps.videoParser) {
    return null;
  }

  if (!scraped.videoUrl) {
    request.log.info({ hasVideoUrl: false }, 'video fallback skipped: no video URL');
    return null;
  }

  await store.incrWithTtl(fallbackStatsKey('triggered', now), STATS_TTL_SECONDS);
  await countAi(store, 'geminiVideo');
  request.log.info({ videoUrl: scraped.videoUrl }, 'triggering video fallback extraction');

  try {
    const videoParsed = await deps.videoParser.parseVideo(
      scraped.videoUrl,
      scraped.caption,
      primaryParsed ?? undefined,
    );

    if (videoParsed.isRecipe === false) {
      request.log.info({}, 'video fallback: video analysis found no recipe');
      await store.incrWithTtl(fallbackStatsKey('failed', now), STATS_TTL_SECONDS);
      return null;
    }

    await store.incrWithTtl(fallbackStatsKey('success', now), STATS_TTL_SECONDS);
    request.log.info(
      { ingredientCount: videoParsed.ingredients.length, stepCount: videoParsed.steps.length },
      'video fallback extraction succeeded',
    );
    return videoParsed;
  } catch (err) {
    request.log.warn(
      { error: (err as Error).message },
      'video fallback extraction failed',
    );
    await store.incrWithTtl(fallbackStatsKey('failed', now), STATS_TTL_SECONDS);
    return null;
  }
}

/**
 * Registers `POST /extract`. The pipeline: validate URL -> serve from cache or
 * join an in-flight extraction for the same canonical post -> reserve per-device
 * monthly quota atomically before the global circuit breaker (Instagram/TikTok
 * only) -> scrape -> caption-dedupe -> DeepSeek / Gemini text / Gemini video ->
 * merge -> normalize -> cache -> bounded background Discover indexing -> return.
 */
export function registerExtractRoute(app: FastifyInstance, deps: ExtractDeps): void {
  const { store, limits, supabase } = deps;
  const cacheTtlSeconds = limits.extractCacheTtlDays * 24 * 60 * 60;
  const webLlmLimit = limits.globalDailyWebLlmLimit ?? DEFAULT_GLOBAL_DAILY_WEB_LLM_LIMIT;

  const deviceWebLlmLimit = limits.deviceDailyWebLlmLimit ?? DEFAULT_DEVICE_DAILY_WEB_LLM_LIMIT;

  /** In-process singleflight map keyed on `canonical` to coalesce concurrent bursts. */
  const inflight = new Map<string, Promise<ExtractedRecipe>>();

  /** Bounded background queue for Discover indexing, drained on graceful close. */
  let activeIndexTasks = 0;
  const indexQueue: (() => Promise<void>)[] = [];
  let drainResolvers: (() => void)[] = [];

  function checkDrained(): void {
    if (activeIndexTasks === 0 && indexQueue.length === 0 && drainResolvers.length > 0) {
      const resolvers = drainResolvers;
      drainResolvers = [];
      for (const resolve of resolvers) resolve();
    }
  }

  function pumpIndexQueue(): void {
    while (activeIndexTasks < INDEX_MAX_CONCURRENT && indexQueue.length > 0) {
      const task = indexQueue.shift()!;
      activeIndexTasks++;
      task().finally(() => {
        activeIndexTasks--;
        pumpIndexQueue();
        checkDrained();
      });
    }
  }

  function enqueueIndex(task: () => Promise<void>, log: { warn: (obj: object, msg: string) => void }): void {
    if (indexQueue.length >= INDEX_MAX_QUEUED) {
      log.warn({ queued: indexQueue.length }, 'discover: index queue full, dropping background task');
      return;
    }
    indexQueue.push(task);
    pumpIndexQueue();
  }

  app.addHook('onClose', async () => {
    if (activeIndexTasks === 0 && indexQueue.length === 0) return;
    await new Promise<void>((resolve) => {
      drainResolvers.push(resolve);
    });
  });

  app.post<{ Body: { url?: unknown } }>('/extract', async (request) => {
    const url = assertHttpUrl(request.body?.url);
    const platform = detectPlatform(url);
    // Reject links we can already tell won't work (a profile instead of a post,
    // a YouTube link) before the cache lookup and before any metering, so the
    // user gets a message naming the real problem and pays nothing for it.
    assertExtractableUrl(url, platform);
    const now = new Date();

    // Key on the post's identity, not the link's text: the same reel shared
    // three ways is one cache entry, so the first extraction serves everyone.
    const canonical = canonicalCacheKey(url, platform);

    // A cache hit costs nothing, so it must not consume the caller's quota or
    // the daily budget. This is also what neuters "hammer one link" abuse.
    const cached = await store.getJson<ExtractedRecipe>(cacheKey(canonical));
    if (cached) {
      request.log.info({ url, canonical, platform, cacheHit: true }, 'extract served from cache');
      await store.incrWithTtl(statsKey('hit', now), STATS_TTL_SECONDS);
      // Hand back the caller's own link rather than whoever extracted it first,
      // so their local duplicate detection matches what they actually pasted.
      return { ...cached, sourceUrl: url };
    }

    // Coalesce concurrent requests for the same uncached URL in-process so a
    // viral link triggers one upstream scrape/LLM pipeline instead of N.
    const pending = inflight.get(canonical);
    if (pending) {
      request.log.info({ url, canonical, platform, coalesced: true }, 'extract joined in-flight request');
      // A rate limit belongs to the caller who hit it, so don't pass it on:
      // carry on and extract under this caller's own limits.
      const shared = await pending.catch((error: unknown) => {
        if (error instanceof HttpError && error.code === 'rate_limited') return null;
        throw error;
      });
      if (shared) {
        await store.incrWithTtl(statsKey('hit', now), STATS_TTL_SECONDS);
        return { ...shared, sourceUrl: url };
      }
    }

    await store.incrWithTtl(statsKey('miss', now), STATS_TTL_SECONDS);

    const known = await store.getJson<{ message: string }>(negativeExtractKey(canonical));
    if (known) {
      request.log.info({ canonical }, 'extract: known non-recipe served from negative cache');
      await countAi(store, 'extractNegativeHit');
      throw unprocessable(known.message, 'not_a_recipe');
    }

    const metered = isMetered(platform);
    const deviceId = deviceIdOf(request);
    const deviceQuotaKey = `q:dev:${deviceId}:${monthKey(now)}`;
    let reservedDeviceQuota = false;

    if (metered) {
      // Reserve per-device monthly allowance atomically BEFORE incrementing
      // the global daily budget. Checking per-device first prevents a single
      // over-quota user from burning `g:day:...` and DoS-ing everyone else,
      // and incrementing up front closes the concurrent TOCTOU bypass.
      const entitlement = await resolveEntitlement({ store, supabase }, request, now.getTime());
      const limit = entitlement.plus
        ? limits.plusDeviceExtractionLimit
        : limits.monthlyDeviceExtractionLimit;

      // The counter stays keyed on the install, never on the signed-in user,
      // even though the *limit* now depends on who is signed in. Switching the
      // bucket on sign-in would hand someone a second free allowance for the
      // cost of signing out.
      const reserved = await store.incrWithTtl(deviceQuotaKey, MONTH_TTL_SECONDS);
      if (reserved > limit) {
        await refundQuota(store, deviceQuotaKey);
        throw quotaExceeded(
          `You've used all ${limit} AI extractions this month. Blog & website recipes are still unlimited.`,
        );
      }
      reservedDeviceQuota = true;

      // Global ceiling after per-device quota: when the service is out of
      // budget for the day, refund the caller's reservation and reject.
      const today = await store.incrWithTtl(`g:day:${dayKey(now)}`, DAY_TTL_SECONDS);
      if (today > limits.globalDailyExtractionLimit) {
        await refundQuota(store, deviceQuotaKey);
        reservedDeviceQuota = false;
        request.log.warn({ today }, 'global daily extraction ceiling reached');
        throw atCapacity(
          "Morsel is at capacity today. Please try again tomorrow - blog & website links still work.",
        );
      }
    }

    const runExtraction = async (): Promise<ExtractedRecipe> => {
      try {
        const scraped = await scraperFor(platform, deps).scrape(url);

        // Same caption already extracted from another link (a cross-posted or
        // reposted reel): reuse that result. Like a cache hit, it skips every
        // model call, isn't charged to the caller's quota and adds nothing new to
        // Discover. The scrape was already paid for, so only social posts, where
        // the AI is the expensive part, are checked.
        const fingerprint = metered ? captionFingerprint(scraped.caption) : null;
        if (fingerprint) {
          const original = await store.getJson<string>(captionCacheKey(fingerprint));
          const repost = original ? await store.getJson<ExtractedRecipe>(cacheKey(original)) : null;
          if (repost) {
            if (reservedDeviceQuota) {
              await refundQuota(store, deviceQuotaKey);
              reservedDeviceQuota = false;
            }
            request.log.info({ url, canonical, original }, 'extract served from a matching caption');
            await store.incrWithTtl(captionHitStatsKey(now), STATS_TTL_SECONDS);
            // Cache this link too, so the next request for it skips the scrape.
            await store.setJson(cacheKey(canonical), repost, cacheTtlSeconds);
            return { ...repost, sourceUrl: url };
          }
        }

        // =========================================================================
        // THREE-LEVEL EXTRACTION ARCHITECTURE
        // Level 1: DeepSeek text analysis (cheap, tried first to hold down Gemini usage)
        // Level 2: Gemini text parse (if DeepSeek is unavailable or insufficient)
        // Level 3: Gemini video fallback (expensive, if Level 1+2 insufficient)
        // =========================================================================

        const captionVerdict = assessCaption(scraped.caption);
        // A blog's complete JSON-LD (macros included) is used as-is: no model call.
        const structured = scraped.structured ?? null;
        if (structured) {
          request.log.info({}, 'complete JSON-LD recipe - skipping every AI level');
          await countAi(store, 'jsonLdParse');
        } else if (!metered) {
          // Non-JSON-LD web pages still spend DeepSeek/Gemini; bound them with a
          // separate daily ceiling so unmetered web links can't burn unlimited AI.
          const mine = await store.incrWithTtl(`q:web-llm:${deviceId}:${dayKey(now)}`, DAY_TTL_SECONDS);
          if (mine > deviceWebLlmLimit) {
            throw rateLimited('Too many web recipes parsed today. Please try again tomorrow.');
          }
          const webLlmToday = await store.incrWithTtl(`g:day:web-llm:${dayKey(now)}`, DAY_TTL_SECONDS);
          if (webLlmToday > webLlmLimit) {
            request.log.warn({ webLlmToday }, 'global daily web LLM ceiling reached');
            throw atCapacity(
              'Morsel is at capacity for web recipe parsing today. Please try again tomorrow.',
            );
          }
        }

        const skipTextLevels = Boolean(structured) || (captionVerdict !== 'ok' && Boolean(scraped.videoUrl));

        let primaryParsed: ParsedRecipe | null = null;
        let primaryError: Error | null = null;
        let deepseekResult: DeepSeekResult | null = null;

        if (structured) {
          // nothing to parse
        } else if (skipTextLevels) {
          request.log.info(
            { captionVerdict },
            'caption already known-bad - skipping Levels 1-2, going straight to Level 3 video',
          );
        } else {
          // LEVEL 1: DeepSeek text analysis - cheap, tried first.
          if (scraped.caption.trim()) {
            deepseekResult = await tryDeepSeekExtraction(deps, scraped, null, request, now, store);
          } else {
            request.log.info({}, 'Level 1: no caption available');
          }
        }

        const level1Sufficient = Boolean(
          deepseekResult?.sufficient && deepseekResult.recipe.isRecipe !== false,
        );
        if (level1Sufficient && deepseekResult) {
          request.log.info(
            { confidence: deepseekResult.confidence },
            'Level 1 (DeepSeek) extraction sufficient - stopping',
          );
        }

        // LEVEL 2: Gemini text parse - only spent when DeepSeek couldn't close it
        // out (or isn't configured), and only when the caption wasn't already
        // known-bad with a video to fall back on instead.
        if (!level1Sufficient && !skipTextLevels && scraped.caption.trim()) {
          try {
            await countAi(store, 'geminiText');
            primaryParsed = await deps.parser.parse(scraped.caption);
          } catch (err) {
            primaryError = err as Error;
            request.log.info(
              { error: primaryError.message },
              'Level 2 (Gemini text) extraction failed',
            );
          }
        }

        let level2Sufficient = false;
        if (!level1Sufficient && primaryParsed && primaryParsed.isRecipe !== false) {
          const completeness = assessCompleteness(scraped, primaryParsed);
          level2Sufficient = completeness.isComplete && completeness.confidence >= 0.6;
          if (level2Sufficient) {
            request.log.info(
              {
                confidence: completeness.confidence,
                ingredientCount: completeness.details.ingredientCount,
                stepCount: completeness.details.stepCount,
              },
              'Level 2 (Gemini text) extraction sufficient - stopping',
            );
          }
        }

        let finalParsed: ParsedRecipe;

        if (structured) {
          finalParsed = structured;
        } else if (level1Sufficient && deepseekResult) {
          finalParsed = deepseekResult.recipe;
        } else if (level2Sufficient && primaryParsed) {
          finalParsed = primaryParsed;
        } else {
          // LEVEL 3: Gemini video fallback (if video URL available)
          const needsVideo = Boolean(scraped.videoUrl);
          let videoParsed: ParsedRecipe | null = null;

          if (needsVideo) {
            const bestTextResult = primaryParsed ?? deepseekResult?.recipe ?? null;
            request.log.info(
              {
                reason: skipTextLevels
                  ? 'caption_known_bad'
                  : primaryParsed
                    ? 'gemini_insufficient'
                    : 'no_text_result',
              },
              'proceeding to Level 3 (Gemini video)',
            );
            videoParsed = await tryVideoFallback(deps, scraped, bestTextResult, request, now, store);
          }

          // Determine final result from all levels
          if (videoParsed && videoParsed.isRecipe !== false) {
            // Merge video result with best text result if both available
            const bestTextResult = primaryParsed ?? deepseekResult?.recipe ?? null;
            if (bestTextResult && bestTextResult.isRecipe !== false) {
              const merged = mergeRecipes(bestTextResult, videoParsed);
              request.log.info(
                {
                  videoContributions: merged.videoContributions,
                  mergedConfidence: merged.mergedConfidence,
                },
                'merged text and video extraction results',
              );
              finalParsed = merged;
            } else {
              finalParsed = videoParsed;
            }
          } else if (primaryParsed && primaryParsed.isRecipe !== false) {
            // Fall back to the Gemini text result
            finalParsed = primaryParsed;
          } else if (deepseekResult?.recipe && deepseekResult.recipe.isRecipe !== false) {
            // DeepSeek had something even if not "sufficient"
            finalParsed = deepseekResult.recipe;
          } else {
            // No usable result from any level
            if (primaryError) {
              throw primaryError;
            }
            throw unprocessable(
              'Could not extract a recipe from this link. The video may not contain a recipe, ' +
              'or the content could not be analyzed.',
              'not_a_recipe',
            );
          }
        }

        const recipe = normalizeRecipe(url, platform, scraped, finalParsed);

        const validated = validateExtractedRecipe(recipe);
        if (!validated.success) {
          request.log.error(
            { url, errors: validated.errors },
            'normalization produced an invalid ExtractedRecipe',
          );
          throw new HttpError(500, 'internal_error', 'Something went wrong.');
        }

        await store.setJson(cacheKey(canonical), recipe, cacheTtlSeconds);
        // Only record the caption when the caption text alone was sufficient
        // (Level 1 or 2). A recipe derived from the video belongs to this post's
        // video, not to its caption - a creator's fixed boilerplate caption must
        // not hand this video's recipe to their next video.
        if (fingerprint && (level1Sufficient || level2Sufficient)) {
          await store.setJson(captionCacheKey(fingerprint), canonical, cacheTtlSeconds);
        }

        // A short link (vm.tiktok.com/…) can't be canonicalised before scraping,
        // but the scraper hands back the platform's own id. Writing an alias under
        // that id means the next person who pastes the full URL gets a free hit.
        const alias = cacheKeyFromShortcode(platform, scraped.shortcode);
        if (alias && alias !== canonical) {
          await store.setJson(cacheKey(alias), recipe, cacheTtlSeconds);
        }

        // Discover: make this extraction searchable via bounded background queue.
        if (deps.indexer) {
          const indexer = deps.indexer;
          const indexKey = alias ?? canonical;
          const facets = facetsFromParsed(finalParsed);
          const ownerUsername = scraped.ownerUsername;
          const statedMinutes = scraped.totalMinutes;
          const log = request.log;
          enqueueIndex(async () => {
            await indexer.index(indexKey, recipe, ownerUsername, log, facets, statedMinutes);
          }, log);
        }

        return recipe;
      } catch (error) {
        // Refund the caller's monthly quota reservation on any failure so a
        // failed extraction or negative-cached link never burns an allowance.
        if (reservedDeviceQuota) {
          await refundQuota(store, deviceQuotaKey);
          reservedDeviceQuota = false;
        }
        if (error instanceof HttpError && error.code === 'not_a_recipe') {
          await store.setJson(negativeExtractKey(canonical), { message: error.message }, NEGATIVE_TTL_SECONDS);
        }
        throw error;
      }
    };

    const promise = runExtraction();
    inflight.set(canonical, promise);
    try {
      return await promise;
    } finally {
      if (inflight.get(canonical) === promise) {
        inflight.delete(canonical);
      }
    }
  });
}
