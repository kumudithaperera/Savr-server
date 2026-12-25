import { upstreamError } from './errors.js';

/** Base wait before the first retry; each later retry doubles it. */
export const GEMINI_RETRY_DELAY_MS = 1500;

/** Total attempts, counting the first call. */
export const GEMINI_MAX_ATTEMPTS = 3;

/**
 * A 429 whose RetryInfo asks for longer than this is a spent daily quota, not
 * a per-minute burst - waiting a few seconds won't help, so it isn't retried.
 */
export const GEMINI_MAX_RETRY_AFTER_MS = 10_000;

/** Default per-attempt HTTP timeout for text Gemini calls. */
export const GEMINI_TEXT_TIMEOUT_MS = 25_000;

/** Per-attempt HTTP timeout for video/multimodal Gemini calls. */
export const GEMINI_VIDEO_TIMEOUT_MS = 60_000;

/** Max cooldown remembered in-process after a daily-quota 429. */
const MAX_QUOTA_COOLDOWN_MS = 60_000;

/** Statuses worth retrying: per-minute rate limit (429) and "high demand" (503). */
const RETRYABLE = new Set([429, 503]);

interface CooldownEntry {
  until: number;
  dailyExhausted: boolean;
  body: string;
}

/**
 * Shared per-model 429 cooldown so a burst of concurrent callers doesn't
 * amplify a rate-limit or spent-quota error 3x against Gemini.
 */
const modelCooldowns = new Map<string, CooldownEntry>();

/** Clears in-process model cooldowns (used by tests). */
export function resetGeminiCooldowns(): void {
  modelCooldowns.clear();
}

function modelFromEndpoint(endpoint: string): string | null {
  const match = /\/models\/([^:?/]+):/.exec(endpoint);
  return match ? match[1] : null;
}

/**
 * Reads the `retryDelay` ("37s") Gemini puts in a 429's RetryInfo detail.
 * Returns undefined when the body carries none.
 */
export function parseRetryDelayMs(body: string): number | undefined {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  return match ? Number(match[1]) * 1000 : undefined;
}

/**
 * POSTs to Gemini's generateContent, retrying a 429 or 503 up to
 * GEMINI_MAX_ATTEMPTS times with jittered exponential backoff and a shared
 * per-model 429 cooldown.
 *
 * Gemini's free-tier RPM is per project, so a burst of users trips it
 * together; it refills within the minute, so a short wait turns a failed
 * import (and a wasted, already-billed Apify scrape) into added latency
 * (MORSE-78). A 429 that asks to wait longer than GEMINI_MAX_RETRY_AFTER_MS is
 * a spent daily quota and returns at once. Network failures and every other
 * status pass straight through without retrying.
 */
export async function generateContentWithRetry(
  endpoint: string,
  body: string,
  fetchImpl: typeof fetch,
  retryDelayMs: number = GEMINI_RETRY_DELAY_MS,
  timeoutMs: number = GEMINI_TEXT_TIMEOUT_MS,
): Promise<Response> {
  const model = modelFromEndpoint(endpoint);

  if (model) {
    const cooldown = modelCooldowns.get(model);
    if (cooldown) {
      const remaining = cooldown.until - Date.now();
      if (remaining <= 0) {
        modelCooldowns.delete(model);
      } else if (cooldown.dailyExhausted) {
        return new Response(cooldown.body, { status: 429 });
      } else {
        await new Promise((resolve) => setTimeout(resolve, remaining));
      }
    }
  }

  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw upstreamError(`Could not reach Gemini: ${(err as Error).message}`);
    }

    if (!RETRYABLE.has(response.status) || attempt >= GEMINI_MAX_ATTEMPTS) {
      if (model && response.status === 429) {
        const text = await response.text().catch(() => '');
        const retryAfterMs = parseRetryDelayMs(text);
        if (retryAfterMs !== undefined) {
          modelCooldowns.set(model, {
            until: Date.now() + Math.min(retryAfterMs, MAX_QUOTA_COOLDOWN_MS),
            dailyExhausted: retryAfterMs > GEMINI_MAX_RETRY_AFTER_MS,
            body: text,
          });
        }
        return new Response(text, { status: response.status });
      }
      return response;
    }

    // Jitter spreads a burst of callers out so they don't all retry in step.
    let delayMs = retryDelayMs * 2 ** (attempt - 1) * (1 + Math.random() * 0.5);

    if (response.status === 429) {
      // The body has to be read to see RetryInfo; hand back an equivalent
      // Response so a caller that gives up can still read it.
      const text = await response.text().catch(() => '');
      const retryAfterMs = parseRetryDelayMs(text);
      if (retryAfterMs !== undefined && retryAfterMs > GEMINI_MAX_RETRY_AFTER_MS) {
        if (model) {
          modelCooldowns.set(model, {
            until: Date.now() + Math.min(retryAfterMs, MAX_QUOTA_COOLDOWN_MS),
            dailyExhausted: true,
            body: text,
          });
        }
        return new Response(text, { status: response.status });
      }
      if (retryAfterMs !== undefined) {
        delayMs = Math.max(delayMs, retryAfterMs);
        if (model) {
          modelCooldowns.set(model, {
            until: Date.now() + retryAfterMs,
            dailyExhausted: false,
            body: text,
          });
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/**
 * `generationConfig` fields that switch off Gemini 2.5 Flash's "thinking".
 * Thinking is on by default for 2.5 Flash and its tokens are billed as output,
 * which for a short JSON verdict or a tag list is most of the bill and most of
 * the latency - and none of the quality. Only the 2.5 Flash family accepts a
 * zero budget (Pro rejects it), so any other model is left as configured.
 */
export function thinkingOff(model: string): { thinkingConfig?: { thinkingBudget: number } } {
  return /^gemini-2\.5-flash/.test(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {};
}
