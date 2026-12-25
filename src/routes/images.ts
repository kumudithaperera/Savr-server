import type { FastifyInstance } from 'fastify';

import { sha256 } from '../lib/ai-cache.js';
import { requireQuery } from '../lib/query.js';
import type { Store } from '../lib/store.js';
import type { PhotoSearch } from '../services/images.js';

interface ImageSearchDeps {
  photoSearch: PhotoSearch;
  store?: Store;
}

interface ImageSearchBody {
  query?: unknown;
}

const IMAGE_HIT_TTL_SECONDS = 7 * 24 * 60 * 60; // 7d
const IMAGE_MISS_TTL_SECONDS = 24 * 60 * 60; // 1d

function imageCacheKey(query: string): string {
  const norm = query.toLowerCase().replace(/\s+/g, ' ').trim();
  return `img:v1:${sha256(norm)}`;
}

/**
 * Registers `POST /image-search`. Body: `{ query }`. Returns `{ url }` - the
 * photo URL, or null when there's no match or no key is configured.
 *
 * Results are cached in the shared store (7d for hits, 1d for null misses) so
 * Pexels' 200 req/hr quota isn't exhausted by repeated recipe titles.
 */
export function registerImageSearchRoute(app: FastifyInstance, deps: ImageSearchDeps): void {
  const { store } = deps;
  const inflight = new Map<string, Promise<string | null>>();

  app.post<{ Body: ImageSearchBody }>('/image-search', async (request) => {
    const query = requireQuery(request.body?.query);
    const key = imageCacheKey(query);

    if (store) {
      const cached = await store.getJson<{ url: string | null }>(key);
      if (cached) return { url: cached.url };
    }

    let failed = false;
    let pending = inflight.get(key);
    let owner = false;
    if (!pending) {
      owner = true;
      pending = deps.photoSearch.search(query, { onUnconfirmed: () => (failed = true) });
      inflight.set(key, pending);
    }

    try {
      const url = await pending;
      if (owner && store && !failed) {
        try {
          await store.setJson(
            key,
            { url },
            url ? IMAGE_HIT_TTL_SECONDS : IMAGE_MISS_TTL_SECONDS,
          );
        } catch {
          // Cache writes are best-effort.
        }
      }
      return { url };
    } finally {
      if (owner && inflight.get(key) === pending) inflight.delete(key);
    }
  });
}
