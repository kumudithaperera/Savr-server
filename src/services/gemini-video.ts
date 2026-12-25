/**
 * Gemini video-understanding recipe parser.
 *
 * Uses Gemini 2.5 Flash's multimodal capabilities to extract recipe information
 * from video content when the primary text-based extraction is insufficient.
 * Analyzes:
 * - Spoken audio (ingredients and instructions)
 * - On-screen text (measurements, temperatures, timings)
 * - Visual cooking actions (to infer missing steps)
 */

import type { Config } from '../config.js';
import { upstreamError, unprocessable } from '../lib/errors.js';
import { GEMINI_VIDEO_TIMEOUT_MS, generateContentWithRetry } from '../lib/geminiFetch.js';
import { FACET_GUIDE, FACET_SCHEMA_PROPERTIES } from '../lib/facet-rules.js';
import { CATEGORIES, type ParsedRecipe } from '../lib/types.js';
import { validateParsedRecipe } from '../lib/validate.js';

/** Hard byte cap for downloaded videos so a single large video cannot OOM Node. */
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
/** Above this size, upload binary bytes via the Gemini Files API instead of inlineData. */
export const FILES_API_THRESHOLD_BYTES = 15 * 1024 * 1024;
/** Max concurrent video extractions process-wide to bound peak RAM. */
const MAX_CONCURRENT_VIDEO_EXTRACTIONS = 3;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const FILE_POLL_TIMEOUT_MS = 30_000;
const FILE_POLL_INTERVAL_MS = 1_500;
const DELETE_TIMEOUT_MS = 10_000;

export interface VideoRecipeParser {
  /**
   * Analyzes a video to extract recipe information.
   * @param videoUrl URL of the video to analyze
   * @param caption Existing caption text (for context)
   * @param partialRecipe Incomplete recipe from primary extraction (for context)
   */
  parseVideo(
    videoUrl: string,
    caption?: string,
    partialRecipe?: Partial<ParsedRecipe>,
  ): Promise<ParsedRecipe>;
}

// --- process-wide concurrency semaphore ------------------------------------

let activeVideoExtractions = 0;
const videoQueue: (() => void)[] = [];

async function withVideoSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeVideoExtractions >= MAX_CONCURRENT_VIDEO_EXTRACTIONS) {
    await new Promise<void>((resolve) => videoQueue.push(resolve));
  }
  activeVideoExtractions++;
  try {
    return await fn();
  } finally {
    activeVideoExtractions--;
    const next = videoQueue.shift();
    if (next) next();
  }
}

/** Gemini structured-output schema describing the ParsedRecipe shape. */
const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    isRecipe: { type: 'boolean' },
    title: { type: 'string' },
    servings: { type: 'integer' },
    ingredients: { type: 'array', items: { type: 'string' } },
    steps: { type: 'array', items: { type: 'string' } },
    macros: {
      type: 'object',
      properties: {
        calories: { type: 'number' },
        carbs: { type: 'number' },
        protein: { type: 'number' },
        fat: { type: 'number' },
      },
      required: ['calories', 'carbs', 'protein', 'fat'],
    },
    macrosStatedInCaption: { type: 'boolean' },
    suggestedCategory: { type: 'string', enum: [...CATEGORIES] },
    ...FACET_SCHEMA_PROPERTIES,
  },
  required: [
    'isRecipe',
    'title',
    'ingredients',
    'steps',
    'macros',
    'macrosStatedInCaption',
    'suggestedCategory',
    'dietTags',
    'totalMinutes',
  ],
} as const;

const VIDEO_SYSTEM_PROMPT = `You extract a single cooking recipe from the provided video content.

Analyze ALL sources of information in the video:
1. SPOKEN AUDIO: Listen for ingredients, quantities, and instructions being spoken
2. ON-SCREEN TEXT: Read any text overlays showing measurements, temperatures, timings
3. VISUAL ACTIONS: Observe cooking techniques and ingredients being used
4. CAPTIONS/SUBTITLES: Use any embedded text in the video

Return JSON only, matching the provided schema.

Rules:
- isRecipe: true only when the video actually demonstrates or describes a recipe
  - If no recipe content is found, set isRecipe=false with empty arrays
  - NEVER invent a recipe. Do not guess ingredients not shown or mentioned.
- title: a short, human-friendly recipe name based on what is being prepared
- ingredients: one item per array entry, including quantity when stated/shown
  - Extract quantities from both spoken words AND on-screen text
  - If a quantity is clearly shown (e.g., measuring cup being filled) include it
  - If quantity cannot be determined, omit it rather than guessing
- steps: ordered preparation steps, one per array entry
  - Include timings and temperatures when shown or mentioned
  - Describe actions observed in the video
- servings: integer number of servings if stated. If unknown, assume 1.
- macros: per-serving calories (kcal), carbs (g), protein (g), fat (g)
  - If stated in video, use those values with macrosStatedInCaption=true
  - Otherwise estimate from ingredients with macrosStatedInCaption=false
- suggestedCategory: one of meals, drinks, snacks, desserts

Language preservation:
- Write title, ingredients and steps in the SAME language spoken in the video
- Keep ingredient names exactly as spoken (e.g., "haldi" not "turmeric")
- Keep local units and measures as stated

Uncertainty handling:
- If audio is unclear, use visual context to verify
- If conflicting information exists, prefer what is clearly shown/written
- Mark quantities as "approximately" when not precisely stated
- Do not fabricate information not present in the video

Search tags (judge the recipe as written; these never change the fields above):
${FACET_GUIDE}`;

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string }[] } }[];
  error?: { message?: string; code?: number };
}

interface GeminiFileResource {
  name?: string;
  uri?: string;
  mimeType?: string;
  state?: string;
}

interface GeminiFileUploadResponse {
  file?: GeminiFileResource;
  error?: { message?: string; code?: number };
}

/**
 * Downloads a video with a timeout, validates that `content-type` is a `video/*`
 * MIME type (so an HTML page like TikTok's `webVideoUrl` is never sent to
 * Gemini), and enforces `MAX_VIDEO_BYTES` while streaming chunks.
 */
async function downloadVideo(
  videoUrl: string,
  fetchImpl: typeof fetch,
  maxBytes: number = MAX_VIDEO_BYTES,
): Promise<{ bytes: Buffer; mimeType: string }> {
  const response = await fetchImpl(videoUrl, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw upstreamError(`Failed to download video: HTTP ${response.status}`);
  }

  const rawContentType = response.headers?.get('content-type') ?? '';
  const mimeType = rawContentType.split(';')[0].trim().toLowerCase();
  if (!mimeType.startsWith('video/')) {
    throw upstreamError(`Video URL returned non-video content-type: ${mimeType || 'unknown'}`);
  }

  const declaredLength = Number(response.headers?.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw upstreamError(`Video exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB`);
  }

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw upstreamError(`Video exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB`);
        }
        chunks.push(value);
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
    return { bytes: Buffer.concat(chunks, total), mimeType };
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw upstreamError(`Video exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB`);
  }
  return { bytes: buffer, mimeType };
}

/**
 * Uploads raw binary video bytes to the Gemini Files API (`X-Goog-Upload-Protocol: raw`),
 * avoiding multi-copy base64 string concatenation, and polls until the file is `ACTIVE`.
 */
async function uploadToGeminiFiles(
  videoBytes: Buffer,
  mimeType: string,
  config: Pick<Config, 'geminiApiKey'>,
  fetchImpl: typeof fetch,
): Promise<{ uri: string; name?: string }> {
  const uploadEndpoint =
    `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(config.geminiApiKey)}`;

  const response = await fetchImpl(uploadEndpoint, {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Protocol': 'raw',
      'X-Goog-Upload-Header-Content-Length': String(videoBytes.byteLength),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': mimeType,
    },
    body: new Uint8Array(videoBytes),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw upstreamError(`Gemini file upload failed: HTTP ${response.status}`);
  }

  const result = (await response.json()) as GeminiFileUploadResponse;
  const file = result.file;
  if (!file?.uri) {
    throw upstreamError('Gemini file upload returned no URI');
  }

  // Wait for Gemini to finish transcoding the file before calling generateContent.
  if (file.name && file.state && file.state !== 'ACTIVE') {
    await waitForGeminiFileActive(file.name, config, fetchImpl);
  }

  return { uri: file.uri, name: file.name };
}

async function waitForGeminiFileActive(
  fileName: string,
  config: Pick<Config, 'geminiApiKey'>,
  fetchImpl: typeof fetch,
): Promise<void> {
  const deadline = Date.now() + FILE_POLL_TIMEOUT_MS;
  const pollUrl =
    `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${encodeURIComponent(config.geminiApiKey)}`;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, FILE_POLL_INTERVAL_MS));
    const res = await fetchImpl(pollUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw upstreamError(`Gemini file status check failed: HTTP ${res.status}`);
    }
    const status = (await res.json()) as GeminiFileResource;
    if (status.state === 'ACTIVE') return;
    if (status.state === 'FAILED') {
      throw upstreamError('Gemini file processing failed');
    }
  }

  throw upstreamError('Gemini file processing timed out');
}

async function deleteGeminiFile(
  fileName: string,
  config: Pick<Config, 'geminiApiKey'>,
  fetchImpl: typeof fetch,
): Promise<void> {
  const deleteUrl =
    `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${encodeURIComponent(config.geminiApiKey)}`;
  try {
    await fetchImpl(deleteUrl, {
      method: 'DELETE',
      signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
    });
  } catch {
    // Best-effort cleanup; Gemini also expires uploaded files after 48h.
  }
}

export interface GeminiVideoOptions {
  maxVideoBytes?: number;
  filesApiThresholdBytes?: number;
}

/**
 * Creates a video recipe parser backed by Gemini's multimodal API.
 * `fetchImpl` is injectable for testing.
 */
export function createGeminiVideoParser(
  config: Pick<Config, 'geminiApiKey' | 'geminiVideoModel'>,
  fetchImpl: typeof fetch = fetch,
  options: GeminiVideoOptions = {},
): VideoRecipeParser {
  const maxVideoBytes = options.maxVideoBytes ?? MAX_VIDEO_BYTES;
  const filesApiThresholdBytes = options.filesApiThresholdBytes ?? FILES_API_THRESHOLD_BYTES;

  return {
    async parseVideo(
      videoUrl: string,
      caption?: string,
      partialRecipe?: Partial<ParsedRecipe>,
    ): Promise<ParsedRecipe> {
      return withVideoSlot(async () => {
        let downloaded: { bytes: Buffer; mimeType: string };
        try {
          downloaded = await downloadVideo(videoUrl, fetchImpl, maxVideoBytes);
        } catch (err) {
          throw upstreamError(`Could not download video: ${(err as Error).message}`);
        }

        // Build context from caption and partial recipe
        const contextParts: string[] = [];
        if (caption) {
          contextParts.push(`Original caption:\n${caption}`);
        }
        if (partialRecipe) {
          if (partialRecipe.title) {
            contextParts.push(`Partial title from caption: ${partialRecipe.title}`);
          }
          if (partialRecipe.ingredients?.length) {
            contextParts.push(
              `Partial ingredients from caption:\n${partialRecipe.ingredients.join('\n')}`,
            );
          }
          if (partialRecipe.steps?.length) {
            contextParts.push(`Partial steps from caption:\n${partialRecipe.steps.join('\n')}`);
          }
        }

        const userPrompt = contextParts.length > 0
          ? `Analyze this cooking video and extract the complete recipe. Use the following context from the caption to help, but prioritize what you see and hear in the video:\n\n${contextParts.join('\n\n')}`
          : 'Analyze this cooking video and extract the complete recipe.';

        let uploadedFileName: string | undefined;
        let videoPart: Record<string, unknown>;

        try {
          if (downloaded.bytes.byteLength > filesApiThresholdBytes) {
            const uploaded = await uploadToGeminiFiles(
              downloaded.bytes,
              downloaded.mimeType,
              config,
              fetchImpl,
            );
            uploadedFileName = uploaded.name;
            videoPart = {
              fileData: {
                mimeType: downloaded.mimeType,
                fileUri: uploaded.uri,
              },
            };
          } else {
            videoPart = {
              inlineData: {
                mimeType: downloaded.mimeType,
                data: downloaded.bytes.toString('base64'),
              },
            };
          }

          const endpoint =
            `https://generativelanguage.googleapis.com/v1beta/models/` +
            `${config.geminiVideoModel}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

          const response = await generateContentWithRetry(
            endpoint,
            JSON.stringify({
              systemInstruction: { parts: [{ text: VIDEO_SYSTEM_PROMPT }] },
              contents: [
                {
                  role: 'user',
                  parts: [
                    videoPart,
                    { text: userPrompt },
                  ],
                },
              ],
              generationConfig: {
                responseMimeType: 'application/json',
                responseSchema: RESPONSE_SCHEMA,
                temperature: 0.2,
              },
            }),
            fetchImpl,
            undefined,
            GEMINI_VIDEO_TIMEOUT_MS,
          );

          if (!response.ok) {
            const errorBody = await response.text().catch(() => '');
            throw upstreamError(`Gemini returned HTTP ${response.status}: ${errorBody}`);
          }

          const data = (await response.json()) as GeminiResponse;

          if (data.error) {
            throw upstreamError(`Gemini error: ${data.error.message ?? 'Unknown error'}`);
          }

          const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!text) {
            throw unprocessable('Gemini video analysis returned no recipe content.');
          }

          let parsed: ParsedRecipe;
          try {
            parsed = JSON.parse(text) as ParsedRecipe;
          } catch {
            throw unprocessable('Gemini returned malformed recipe JSON from video analysis.');
          }

          const validated = validateParsedRecipe(parsed);
          if (!validated.success) {
            throw unprocessable('Gemini returned a malformed recipe response from video analysis.');
          }
          return validated.data;
        } finally {
          if (uploadedFileName) {
            await deleteGeminiFile(uploadedFileName, config, fetchImpl);
          }
        }
      });
    },
  };
}
