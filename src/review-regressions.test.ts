import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { createStore } from './lib/store.js';
import { createSupabase } from './lib/supabase.js';
import { registerGroceryRoutes } from './routes/grocery.js';
import { registerNutritionRoute } from './routes/nutrition.js';
import { createBrandFirstNutritionLookup } from './services/nutrition.js';

const config = { url: 'https://x.supabase.co', anonKey: 'anon', serviceRoleKey: 'service' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('review regressions', () => {
  it('a rejected token does not cache the user as unsubscribed', async () => {
    const row = { user_id: 'u1', plan: 'plus', expires_at: null };
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('/auth/v1/user')) return json({ id: 'u1' });
      const auth = (init?.headers as Record<string, string>).authorization;
      return auth === 'Bearer stale' ? json({}, 401) : json([row]);
    }) as unknown as typeof globalThis.fetch;
    const supabase = createSupabase(config, createStore({ upstashUrl: '', upstashToken: '' }), { fetch, warn: () => {} });

    expect(await supabase.subscriptionForToken('stale')).toBeNull();
    expect(await supabase.subscriptionForToken('good')).toEqual(row);
  });

  it('acknowledges a RevenueCat event for a deleted account', async () => {
    const fetch = vi.fn(async (input: unknown) =>
      String(input).includes('/rpc/') ? json({ code: '23503' }, 409) : new Response(null, { status: 201 }),
    ) as unknown as typeof globalThis.fetch;
    const supabase = createSupabase(config, createStore({ upstashUrl: '', upstashToken: '' }), { fetch, warn: () => {} });

    const outcome = await supabase.processRevenueCatEvent!(
      { id: 'e1', type: 'RENEWAL', app_user_id: 'u1', event_timestamp_ms: 1, payload: {} },
      null,
    );
    expect(outcome).toBe('superseded');
  });

  it('does not cache a nutrition miss caused by an outage', async () => {
    let down = true;
    const value = {
      macros: { caloriesPer100g: 1, proteinPer100g: 1, carbsPer100g: 1, fatPer100g: 1 },
    };
    const usda = {
      search: vi.fn(async () => {
        if (down) throw new Error('down');
        return value as never;
      }),
    };
    const app = Fastify();
    registerNutritionRoute(app, {
      store: createStore({ upstashUrl: '', upstashToken: '' }),
      nutrition: createBrandFirstNutritionLookup({ usda, off: { search: async () => null } }),
    });
    const ask = async () =>
      (await app.inject({ method: 'POST', url: '/nutrition', payload: { query: 'flour' } })).json();

    expect((await ask()).source).toBeNull();
    down = false;
    expect((await ask()).source).toBe('usda');
  });

  it('a failed grocery lookup leaves no unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const app = Fastify();
    registerGroceryRoutes(app, {
      store: createStore({ upstashUrl: '', upstashToken: '' }),
      foodProfiler: {
        profile: async () => {
          throw new Error('model down');
        },
      },
    });

    const res = await app.inject({ method: 'POST', url: '/grocery/profiles', payload: { keys: ['flour'] } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off('unhandledRejection', unhandled);

    expect(res.statusCode).toBe(500);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('marks a generic stand-in for a brand OFF could not look up as unconfirmed', async () => {
    const value = { macros: { caloriesPer100g: 1, proteinPer100g: 1, carbsPer100g: 1, fatPer100g: 1 } };
    const lookup = createBrandFirstNutritionLookup({
      usda: { search: async () => value as never },
      off: {
        search: async (_query, options) => {
          options?.onUnconfirmed?.();
          return null;
        },
      },
    });
    const onUnconfirmed = vi.fn();

    await lookup.search('Barilla spaghetti', { onUnconfirmed });

    expect(onUnconfirmed).toHaveBeenCalled();
  });
});
