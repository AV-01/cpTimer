import { expect, it } from 'vitest';
import { DEFAULT_FEATURES } from '../src/features.js';
import { CARD_FEATURE, CARD_IDS, defaultLayout, normalise, panelIds } from '../src/layout/model.js';
import { DEFAULT_SETTINGS } from '../src/data/settings.js';

it('keeps Scramble Preview off by default but can add and persist it as an optional panel', () => {
  expect(DEFAULT_FEATURES.preview).toBe(false);
  expect(DEFAULT_SETTINGS.features.preview).toBe(false);
  expect(CARD_IDS).toContain('preview');
  expect(CARD_FEATURE.preview).toBe('preview');

  const added = normalise(null, ['timer', 'scramble', 'stats', 'times', 'preview'])!;
  expect(panelIds(added)).toContain('preview');
  expect(panelIds(defaultLayout(['timer', 'preview'])!)).toContain('preview');
  expect(panelIds(normalise(added, ['timer', 'scramble', 'stats', 'times'])!)).not.toContain('preview');
  expect(panelIds(normalise(added, ['timer', 'scramble', 'stats', 'times', 'preview'])!)).toContain('preview');
});
