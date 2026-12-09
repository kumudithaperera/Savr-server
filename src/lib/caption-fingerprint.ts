import { sha256 } from './ai-cache.js';

/**
 * Recognises the same post shared at two different links: a creator posting
 * one caption on Instagram and TikTok, or a repost with new hashtags. The
 * caption is already in hand after the scrape, so checking it costs one store
 * read and no model call, and a match saves the whole AI pipeline.
 *
 * Only near-identical text matches. A reworded caption, or a recipe that lives
 * only in the video, still goes to the AI.
 */

/**
 * Below this many characters (after cleanup) a caption can't identify a
 * recipe: "Dinner tonight" would collide across unrelated posts.
 */
export const MIN_FINGERPRINT_LENGTH = 200;

/** Lower case, without links, hashtags, mentions, emoji, punctuation or extra spacing. */
export function normalizeCaption(caption: string): string {
  return caption
    .normalize('NFKC')
    .toLowerCase()
    .replace(/https?:\/\/\S+|www\.\S+/g, ' ')
    .replace(/[#@][\p{L}\p{N}_.]+/gu, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A stable id for the caption's recipe text, or null when it's too short to trust. */
export function captionFingerprint(caption: string): string | null {
  const text = normalizeCaption(caption);
  return text.length >= MIN_FINGERPRINT_LENGTH ? sha256(text) : null;
}
