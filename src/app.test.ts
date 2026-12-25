import { describe, expect, it, vi } from 'vitest';

import { buildApp, type AppDeps } from './app.js';
import type { SourcedNutrition } from './services/nutrition.js';
import { unprocessable, upstreamError } from './lib/errors.js';
import type { IntegrityOutcome } from './lib/integrity.js';
import type { ScrapedPost } from './lib/types.js';

/**
 * A scraper stub that records it was called and returns a fixed caption.
 * `shortcode` mirrors the real scrapers, which report the platform's own id
 * (Instagram shortCode / TikTok video id) - the route uses it to alias short
 * links to their canonical entry.
 */
function stubScraper(caption: string, shortcode?: string) {
  return { scrape: vi.fn(async (): Promise<ScrapedPost> => ({ caption, shortcode })) };
}

const parsed = {
  title: 'Pancakes',
  servings: 2,
  ingredients: ['flour', 'eggs'],
  steps: ['mix', 'cook'],
  macros: { calories: 100, carbs: 10, protein: 5, fat: 2 },
  macrosStatedInCaption: false,
  suggestedCategory: 'meals' as const,
};

const macros = {
  caloriesPer100g: 52,
  proteinPer100g: 0.3,
  carbsPer100g: 14,
  fatPer100g: 0.2,
};

const micros = {
  fiberG: 2.4,
  sugarsG: 10.4,
  sodiumMg: 1,
  potassiumMg: 107,
  calciumMg: 6,
  ironMg: 0.12,
  magnesiumMg: 5,
  zincMg: 0.04,
  saturatedFatG: 0,
  monounsaturatedFatG: 0,
  polyunsaturatedFatG: 0.1,
  cholesterolMg: 0,
  vitaminCMg: 4.6,
  vitaminARaeUg: 3,
  vitaminDUg: 0,
};

function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    instagramScraper: stubScraper('ig'),
    tiktokScraper: stubScraper('tt', '7412345678901234567'),
    webScraper: stubScraper('web'),
    parser: { parse: vi.fn(async () => parsed) },
    improver: {} as AppDeps['improver'],
    photoSearch: { search: vi.fn(async () => 'https://images.example/photo.jpg') },
    nutrition: {
      search: vi.fn(async (): Promise<SourcedNutrition | null> => ({
        nutrition: { macros, micros },
        source: 'usda',
      })),
    },
    appSharedSecret: '',
    ...overrides,
  };
}

describe('POST /extract routing', () => {
  it('routes a TikTok URL to the TikTok scraper', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);
    const res = await app.inject({
      method: 'POST',
      url: '/extract',
      payload: { url: 'https://www.tiktok.com/@x/video/1' },
    });
    expect(res.statusCode).toBe(200);
    expect(deps.tiktokScraper.scrape).toHaveBeenCalledOnce();
    expect(deps.instagramScraper.scrape).not.toHaveBeenCalled();
    expect(deps.webScraper.scrape).not.toHaveBeenCalled();
    expect(res.json().sourcePlatform).toBe('tiktok');
    await app.close();
  });
});

describe('guardrail', () => {
  it('rejects /extract without the app key when a secret is set', async () => {
    const app = buildApp(makeDeps({ appSharedSecret: 'sekret' }));
    const res = await app.inject({
      method: 'POST',
      url: '/extract',
      payload: { url: 'https://www.tiktok.com/@x/video/1' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('accepts /extract with the correct app key', async () => {
    const app = buildApp(makeDeps({ appSharedSecret: 'sekret' }));
    const res = await app.inject({
      method: 'POST',
      url: '/extract',
      headers: { 'x-morsel-app-key': 'sekret' },
      payload: { url: 'https://www.tiktok.com/@x/video/1' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('leaves /health open', async () => {
    const app = buildApp(makeDeps({ appSharedSecret: 'sekret' }));
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('reports on /health whether the app key is configured, never its value', async () => {
    const guarded = buildApp(makeDeps({ appSharedSecret: 'sekret' }));
    const res = await guarded.inject({ method: 'GET', url: '/health' });
    expect(res.json().appKey).toBe(true);
    expect(res.body).not.toContain('sekret');
    await guarded.close();

    const open = buildApp(makeDeps({ appSharedSecret: '' }));
    expect((await open.inject({ method: 'GET', url: '/health' })).json().appKey).toBe(false);
    await open.close();
  });
});

describe('guardrail: Play Integrity', () => {
  /** A checker that answers `outcome` and records what it was asked. */
  function fakeIntegrity(outcome: IntegrityOutcome) {
    return { check: vi.fn(async () => outcome) };
  }

  const extract = (app: ReturnType<typeof buildApp>, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/extract',
      headers: { 'x-morsel-device-id': 'device-1', ...headers },
      payload: { url: 'https://www.tiktok.com/@x/video/1' },
    });

  it('refuses /extract with 403 on an explicit not-genuine verdict', async () => {
    const deps = makeDeps({ integrity: fakeIntegrity({ kind: 'rejected', reason: 'sideloaded' }) });
    const app = buildApp(deps);
    const res = await extract(app, { 'x-morsel-integrity-token': 'tok' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('integrity_failed');
    expect(deps.tiktokScraper.scrape).not.toHaveBeenCalled();
    await app.close();
  });

  it('passes the token, route and device id to the checker', async () => {
    const integrity = fakeIntegrity({ kind: 'genuine' });
    const app = buildApp(makeDeps({ integrity }));
    expect((await extract(app, { 'x-morsel-integrity-token': 'tok' })).statusCode).toBe(200);
    expect(integrity.check).toHaveBeenCalledWith('tok', '/extract', 'device-1');
    await app.close();
  });

  it('fails open when Google is unavailable or the caller has no token', async () => {
    for (const outcome of [
      { kind: 'error', reason: 'timeout' },
      { kind: 'unverified', reason: 'no integrity token' },
    ] as const) {
      const app = buildApp(makeDeps({ integrity: fakeIntegrity(outcome) }));
      expect((await extract(app)).statusCode).toBe(200);
      await app.close();
    }
  });

  it('only checks the AI routes', async () => {
    const integrity = fakeIntegrity({ kind: 'rejected', reason: 'x' });
    const app = buildApp(makeDeps({ integrity }));
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(integrity.check).not.toHaveBeenCalled();
    await app.close();
  });

  it('rate-limits before spending a Google check', async () => {
    const integrity = fakeIntegrity({ kind: 'genuine' });
    const app = buildApp(makeDeps({ integrity, rateLimit: { max: 1, windowMs: 60_000 } }));
    await extract(app);
    expect((await extract(app)).statusCode).toBe(429);
    expect(integrity.check).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('reports on /health whether attestation is configured', async () => {
    const on = buildApp(makeDeps({ integrity: fakeIntegrity({ kind: 'genuine' }) }));
    expect((await on.inject({ method: 'GET', url: '/health' })).json().playIntegrity).toBe(true);
    await on.close();
    const off = buildApp(makeDeps());
    expect((await off.inject({ method: 'GET', url: '/health' })).json().playIntegrity).toBe(false);
    await off.close();
  });
});

// --- metering -------------------------------------------------------------

/** POSTs a link to /extract as a given install. */
function extract(app: ReturnType<typeof buildApp>, url: string, deviceId = 'device-a') {
  return app.inject({
    method: 'POST',
    url: '/extract',
    headers: { 'x-morsel-device-id': deviceId },
    payload: { url },
  });
}

const TIKTOK = (n: number) => `https://www.tiktok.com/@x/video/${n}`;

/** Production defaults, narrowed per test to keep cases short. */
const LIMITS = {
  monthlyDeviceExtractionLimit: 50,
  plusDeviceExtractionLimit: 500,
  globalDailyExtractionLimit: 200,
  extractCacheTtlDays: 30,
};

describe('extraction cache', () => {
  it('serves an identical link from cache without scraping again', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);

    const first = await extract(app, TIKTOK(1));
    const second = await extract(app, TIKTOK(1));

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(deps.tiktokScraper.scrape).toHaveBeenCalledOnce();
    expect(deps.parser.parse).toHaveBeenCalledOnce();
    await app.close();
  });

  it('does not charge quota for a cache hit', async () => {
    const deps = makeDeps();
    const app = buildApp({ ...deps, limits: { ...LIMITS, monthlyDeviceExtractionLimit: 1 } });

    await extract(app, TIKTOK(1));
    // The same link again would be the second extraction if it were metered.
    const cached = await extract(app, TIKTOK(1));

    expect(cached.statusCode).toBe(200);
    await app.close();
  });
});

describe('canonical cache keys', () => {
  const IG = 'https://www.instagram.com/reel/ABC123/';

  it('treats the ways one reel gets shared as a single extraction', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);

    const bare = await extract(app, IG);
    const shared = await extract(app, `${IG}?igsh=MzRlODBiNWFl`);
    const copied = await extract(app, 'https://instagram.com/reel/ABC123?utm_source=ig_web_copy');

    expect([bare.statusCode, shared.statusCode, copied.statusCode]).toEqual([200, 200, 200]);
    // The whole point: one paid extraction, not three.
    expect(deps.instagramScraper.scrape).toHaveBeenCalledOnce();
    await app.close();
  });

  it('charges quota only for the first of those', async () => {
    const deps = makeDeps();
    const app = buildApp({ ...deps, limits: { ...LIMITS, monthlyDeviceExtractionLimit: 1 } });

    expect((await extract(app, IG)).statusCode).toBe(200);
    // Would be over quota if the tagged variant counted as a second extraction.
    expect((await extract(app, `${IG}?igsh=xyz`)).statusCode).toBe(200);
    await app.close();
  });

  it('returns the caller their own link, not the first extractor\'s', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);

    await extract(app, IG);
    const tagged = `${IG}?igsh=MzRlODBiNWFl`;
    const res = await extract(app, tagged);

    // Otherwise the app would save a recipe whose source link isn't the one
    // pasted, breaking its local duplicate detection later.
    expect(res.json().sourceUrl).toBe(tagged);
    await app.close();
  });

  it('lets a TikTok short link and the full URL share one entry', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);

    // The stub scraper reports the video id, as the real one does.
    const short = await extract(app, 'https://vm.tiktok.com/ZMabc123/');
    const full = await extract(app, 'https://www.tiktok.com/@chef/video/7412345678901234567');

    expect([short.statusCode, full.statusCode]).toEqual([200, 200]);
    expect(deps.tiktokScraper.scrape).toHaveBeenCalledOnce();
    await app.close();
  });

  it('still separates genuinely different posts', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);

    await extract(app, 'https://www.instagram.com/reel/AAA/');
    await extract(app, 'https://www.instagram.com/reel/BBB/');

    expect(deps.instagramScraper.scrape).toHaveBeenCalledTimes(2);
    await app.close();
  });
});

describe('cache statistics', () => {
  it('reports hits, misses and hit rate on /health', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);

    await extract(app, 'https://www.instagram.com/reel/STATS1/'); // miss
    await extract(app, 'https://www.instagram.com/reel/STATS1/?igsh=x'); // hit
    await extract(app, 'https://www.instagram.com/reel/STATS2/'); // miss

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.json().cache).toMatchObject({ hits: 1, misses: 2 });
    expect(health.json().cache.hitRate).toBeCloseTo(0.33, 2);
    await app.close();
  });

  it('reports a null hit rate before any traffic', async () => {
    const app = buildApp(makeDeps());
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.json().cache).toMatchObject({ hits: 0, misses: 0, hitRate: null });
    await app.close();
  });
});

describe('per-device monthly quota', () => {
  it('rejects a metered link once the install is over its allowance', async () => {
    const deps = makeDeps();
    const app = buildApp({ ...deps, limits: { ...LIMITS, monthlyDeviceExtractionLimit: 2 } });

    expect((await extract(app, TIKTOK(1))).statusCode).toBe(200);
    expect((await extract(app, TIKTOK(2))).statusCode).toBe(200);
    const third = await extract(app, TIKTOK(3));

    expect(third.statusCode).toBe(429);
    expect(third.json().code).toBe('quota_exceeded');
    await app.close();
  });

  it('meters each install separately', async () => {
    const deps = makeDeps();
    const app = buildApp({ ...deps, limits: { ...LIMITS, monthlyDeviceExtractionLimit: 1 } });

    await extract(app, TIKTOK(1), 'device-a');
    expect((await extract(app, TIKTOK(2), 'device-a')).statusCode).toBe(429);
    expect((await extract(app, TIKTOK(3), 'device-b')).statusCode).toBe(200);
    await app.close();
  });

  it('leaves web & blog links unlimited', async () => {
    const deps = makeDeps();
    const app = buildApp({ ...deps, limits: { ...LIMITS, monthlyDeviceExtractionLimit: 1 } });

    await extract(app, TIKTOK(1));
    expect((await extract(app, TIKTOK(2))).statusCode).toBe(429);
    // Same install, past the cap: a recipe blog still extracts.
    const blog = await extract(app, 'https://example.com/recipes/pancakes');
    expect(blog.statusCode).toBe(200);
    expect(blog.json().sourcePlatform).toBe('web');
    await app.close();
  });
});

describe('global daily circuit breaker', () => {
  it('stops metered extractions for everyone once the day is spent', async () => {
    const deps = makeDeps();
    const app = buildApp({ ...deps, limits: { ...LIMITS, globalDailyExtractionLimit: 1 } });

    expect((await extract(app, TIKTOK(1), 'device-a')).statusCode).toBe(200);
    const overflow = await extract(app, TIKTOK(2), 'device-b');

    expect(overflow.statusCode).toBe(503);
    expect(overflow.json().code).toBe('at_capacity');
    await app.close();
  });

  it('still allows web & blog links at capacity', async () => {
    const deps = makeDeps();
    const app = buildApp({ ...deps, limits: { ...LIMITS, globalDailyExtractionLimit: 1 } });

    await extract(app, TIKTOK(1));
    expect((await extract(app, 'https://example.com/soup')).statusCode).toBe(200);
    await app.close();
  });
});

// --- /improve -------------------------------------------------------------

const RECIPE = { title: 'Pancakes', ingredients: ['flour', 'eggs'], steps: ['mix'] };

/** An improver stub that records it was called and returns a fixed result. */
function stubImprover() {
  return {
    suggestSubstitutes: vi.fn(async () => ({ substitutes: [] })),
    makeHealthier: vi.fn(async () => ({ title: 'Pancakes', ingredients: [], steps: [] })),
    reconcileSteps: vi.fn(async () => ({ steps: [] })),
  } as unknown as AppDeps['improver'];
}

function improve(app: ReturnType<typeof buildApp>, mode = 'substitutes') {
  return app.inject({ method: 'POST', url: '/improve', payload: { mode, recipe: RECIPE } });
}

describe('improve daily circuit breaker', () => {
  it('stops AI improvements for everyone once the day is spent', async () => {
    const app = buildApp(makeDeps({ improver: stubImprover(), globalDailyImproveLimit: 1 }));

    expect((await improve(app)).statusCode).toBe(200);
    const overflow = await improve(app, 'healthier');

    expect(overflow.statusCode).toBe(503);
    expect(overflow.json().code).toBe('at_capacity');
    await app.close();
  });

  it('counts a failed improvement, which already cost us a Gemini request', async () => {
    const improver = stubImprover();
    improver.suggestSubstitutes = vi.fn(async () => {
      throw upstreamError('Gemini said no.');
    });
    const app = buildApp(makeDeps({ improver, globalDailyImproveLimit: 1 }));

    expect((await improve(app)).statusCode).toBe(502);
    expect((await improve(app)).statusCode).toBe(503);
    await app.close();
  });

  it('does not charge the ceiling for a body that never reaches Gemini', async () => {
    const improver = stubImprover();
    const app = buildApp(makeDeps({ improver, globalDailyImproveLimit: 1 }));

    // Rejected on validation, so the one allowance of the day is still there.
    const rejected = await app.inject({
      method: 'POST',
      url: '/improve',
      payload: { mode: 'nonsense', recipe: RECIPE },
    });
    expect(rejected.statusCode).toBe(422);

    expect((await improve(app)).statusCode).toBe(200);
    expect(improver.suggestSubstitutes).toHaveBeenCalledOnce();
    await app.close();
  });

  it('leaves the extraction budget alone', async () => {
    const app = buildApp(
      makeDeps({ improver: stubImprover(), globalDailyImproveLimit: 1 }),
    );

    // Spending the improve ceiling must not close the separate extract ceiling:
    // /improve costs Gemini only, never the Apify credit /extract is sized on.
    expect((await improve(app)).statusCode).toBe(200);
    expect((await improve(app, 'healthier')).statusCode).toBe(503);
    expect((await extract(app, TIKTOK(1))).statusCode).toBe(200);
    await app.close();
  });
});

describe('blog recipes with complete JSON-LD', () => {
  it('extracts with no model call and reports it in /health', async () => {
    const webScraper = {
      scrape: vi.fn(async () => ({
        caption: 'Title: Pancakes',
        structured: { ...parsed, title: 'Site pancakes', macrosStatedInCaption: true },
        totalMinutes: 25,
      })),
    };
    const deps = makeDeps({ webScraper });
    const app = buildApp(deps);

    const res = await extract(app, 'https://example.com/recipes/site-pancakes');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ title: 'Site pancakes', macrosSource: 'caption' });
    expect(deps.parser.parse).not.toHaveBeenCalled();

    const health = (await app.inject({ method: 'GET', url: '/health' })).json();
    expect(health.ai.saved.jsonLdParse).toBe(1);
    expect(health.ai.calls.geminiText).toBe(0);
    await app.close();
  });
});

describe('improve cache and per-device cap', () => {
  it('answers a repeat of the same request from the cache, free', async () => {
    const improver = stubImprover();
    const app = buildApp(makeDeps({ improver, globalDailyImproveLimit: 1 }));

    const first = await improve(app);
    const second = await improve(app);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    // One model call, and the day's single allowance is still the only one spent.
    expect(improver.suggestSubstitutes).toHaveBeenCalledOnce();
    expect((await improve(app, 'healthier')).statusCode).toBe(503);
    await app.close();
  });

  it('caps one install before it can spend the shared ceiling', async () => {
    const app = buildApp(makeDeps({ improver: stubImprover(), globalDailyImproveLimit: 1000, deviceDailyImproveLimit: 1 }));
    const call = (device: string, goal: string) =>
      app.inject({
        method: 'POST',
        url: '/improve',
        headers: { 'x-morsel-device-id': device },
        payload: { mode: 'healthier', recipe: RECIPE, goal },
      });

    expect((await call('phone-a', 'less fat')).statusCode).toBe(200);
    const over = await call('phone-a', 'less sugar');
    expect(over.statusCode).toBe(429);
    expect(over.json().code).toBe('rate_limited');
    expect((await call('phone-b', 'less sugar')).statusCode).toBe(200);
    await app.close();
  });
});

// --- nothing uncertain is ever cached -------------------------------------

describe('unextractable links', () => {
  it('rejects an Instagram profile without calling the scraper at all', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);

    const res = await extract(app, 'https://www.instagram.com/cookingwithme/');

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('unsupported_link');
    // The whole point: no Apify spend, no Gemini spend, on a link we could tell
    // was wrong from its shape.
    expect(deps.instagramScraper.scrape).not.toHaveBeenCalled();
    expect(deps.parser.parse).not.toHaveBeenCalled();
    await app.close();
  });

  it('does not spend the caller quota on an unsupported link', async () => {
    const deps = makeDeps();
    const app = buildApp({ ...deps, limits: { ...LIMITS, monthlyDeviceExtractionLimit: 1 } });

    await extract(app, 'https://www.youtube.com/watch?v=abc123');
    // If the rejected YouTube link had burned the single allowance, this would 429.
    const after = await extract(app, TIKTOK(1));

    expect(after.statusCode).toBe(200);
    await app.close();
  });
});

describe('caching invariant: only a confident parse is stored', () => {
  it('does not cache a link whose caption held no recipe as a recipe', async () => {
    // The parser reports "this is not a recipe" rather than improvising.
    const parser = { parse: vi.fn(async () => ({ ...parsed, isRecipe: false })) };
    const deps = makeDeps({ parser });
    const app = buildApp(deps);

    const first = await extract(app, TIKTOK(9));
    const second = await extract(app, TIKTOK(9));

    expect(first.statusCode).toBe(422);
    expect(first.json().code).toBe('not_a_recipe');
    // Second attempt must fail the same way. Had an invented recipe been
    // cached, this would return 200 and serve that guess to everyone who
    // pastes the link for the next year. The *failure* is remembered for a
    // week instead, so the repeat costs no model call.
    expect(second.statusCode).toBe(422);
    expect(second.json().code).toBe('not_a_recipe');
    expect(second.json().message).toBe(first.json().message);
    expect(parser.parse).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('does not cache a scrape that failed its caption gate', async () => {
    const scraper = {
      scrape: vi.fn(async () => {
        throw unprocessable('caption has no recipe in it', 'caption_only');
      }),
    };
    const deps = makeDeps({ instagramScraper: scraper as unknown as AppDeps['instagramScraper'] });
    const app = buildApp(deps);

    const IG_REEL = 'https://www.instagram.com/reel/ABC123/';
    const first = await extract(app, IG_REEL);
    const second = await extract(app, IG_REEL);

    expect(first.statusCode).toBe(422);
    expect(first.json().code).toBe('caption_only');
    expect(second.statusCode).toBe(422);
    expect(scraper.scrape).toHaveBeenCalledTimes(2);
    expect(deps.parser.parse).not.toHaveBeenCalled();
    await app.close();
  });

  it('still caches a genuine recipe', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);

    await extract(app, TIKTOK(10));
    const second = await extract(app, TIKTOK(10));

    expect(second.statusCode).toBe(200);
    expect(deps.parser.parse).toHaveBeenCalledOnce();
    await app.close();
  });
});

/**
 * These two routes exist so the Pexels and USDA keys stay on the server instead
 * of being inlined into the app bundle, where anyone could pull them out of the
 * APK. The tests that matter are therefore about the trust boundary: the routes
 * must be behind the same guardrail as the expensive ones, and must never echo
 * anything but the value the app needs.
 */
describe('POST /image-search', () => {
  it('returns the photo url for a query', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);
    const res = await app.inject({
      method: 'POST',
      url: '/image-search',
      payload: { query: 'pancakes' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ url: 'https://images.example/photo.jpg' });
    expect(deps.photoSearch.search).toHaveBeenCalledWith('pancakes', expect.anything());
    await app.close();
  });

  it('rejects a missing query', async () => {
    const app = buildApp(makeDeps());
    const res = await app.inject({ method: 'POST', url: '/image-search', payload: {} });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('is behind the app-key guardrail', async () => {
    const deps = makeDeps({ appSharedSecret: 'sekret' });
    const app = buildApp(deps);
    const res = await app.inject({
      method: 'POST',
      url: '/image-search',
      payload: { query: 'pancakes' },
    });
    expect(res.statusCode).toBe(401);
    expect(deps.photoSearch.search).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('POST /nutrition', () => {
  it('returns macros for a query', async () => {
    const deps = makeDeps();
    const app = buildApp(deps);
    const res = await app.inject({
      method: 'POST',
      url: '/nutrition',
      payload: { query: 'apple' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ macros, micros, source: 'usda' });
    expect(deps.nutrition.search).toHaveBeenCalledWith('apple', expect.anything());
    await app.close();
  });

  it('returns null macros and micros when nothing matched', async () => {
    const app = buildApp(makeDeps({ nutrition: { search: vi.fn(async () => null) } }));
    const res = await app.inject({
      method: 'POST',
      url: '/nutrition',
      payload: { query: 'nonsense' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ macros: null, micros: null, source: null });
    await app.close();
  });

  it('is behind the app-key guardrail', async () => {
    const deps = makeDeps({ appSharedSecret: 'sekret' });
    const app = buildApp(deps);
    const res = await app.inject({
      method: 'POST',
      url: '/nutrition',
      payload: { query: 'apple' },
    });
    expect(res.statusCode).toBe(401);
    expect(deps.nutrition.search).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('guardrail secret comparison', () => {
  it('rejects a key of the wrong length without throwing', async () => {
    const app = buildApp(makeDeps({ appSharedSecret: 'sekret' }));
    const res = await app.inject({
      method: 'POST',
      url: '/nutrition',
      headers: { 'x-morsel-app-key': 'much-longer-than-the-real-one' },
      payload: { query: 'apple' },
    });
    // `timingSafeEqual` throws on mismatched lengths, so this would 500 if the
    // length check weren't done first.
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('rejects a same-length near-miss', async () => {
    const app = buildApp(makeDeps({ appSharedSecret: 'sekret' }));
    const res = await app.inject({
      method: 'POST',
      url: '/nutrition',
      headers: { 'x-morsel-app-key': 'sekrfr' },
      payload: { query: 'apple' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
