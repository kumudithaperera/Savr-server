import { describe, expect, it } from 'vitest';

import { captionFingerprint, normalizeCaption } from './caption-fingerprint.js';

const RECIPE =
  'Garlic chicken and broccoli rice. You need 2 chicken breasts, 1 cup rice, 1 head of ' +
  'broccoli, 4 cloves garlic, 2 tbsp soy sauce and 1 tbsp honey. Cook the rice, sear the ' +
  'chicken for 6 minutes a side, add the broccoli and sauce, and simmer for 5 minutes.';

describe('normalizeCaption', () => {
  it('drops hashtags, mentions, links, emoji, case and spacing', () => {
    expect(
      normalizeCaption('Hello  @chef_x 🔥 WORLD #dinner #easy https://example.com/a?b=1\n\nbye!'),
    ).toBe('hello world bye');
  });
});

describe('captionFingerprint', () => {
  it('gives the same value for a repost with different tags, emoji and mentions', () => {
    const instagram = `${RECIPE} 🍗🔥 #dinner #mealprep @cook`;
    const tiktok = `🔥 ${RECIPE.toUpperCase()}\n\n#fyp #foodtok https://cook.example`;
    expect(captionFingerprint(instagram)).not.toBeNull();
    expect(captionFingerprint(instagram)).toBe(captionFingerprint(tiktok));
  });

  it('differs when words are added or changed (exact text only)', () => {
    expect(captionFingerprint(`${RECIPE} Link in bio.`)).not.toBe(captionFingerprint(RECIPE));
    expect(captionFingerprint(RECIPE)).not.toBe(
      captionFingerprint(RECIPE.replace('2 chicken breasts', '3 chicken thighs')),
    );
  });

  it('skips captions too short to identify a recipe', () => {
    expect(captionFingerprint('Dinner tonight 🔥 #yum')).toBeNull();
    expect(captionFingerprint(`${'#food '.repeat(80)}`)).toBeNull();
  });
});
