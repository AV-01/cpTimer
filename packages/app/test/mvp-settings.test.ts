import { describe, expect, it } from 'vitest';
import { MVP_DECIMAL_OPTIONS, MVP_SETTINGS_TABS } from '../src/components/MvpSettingsDialog.js';
import { withDefaults } from '../src/data/settings.js';
import { DEFAULT_FEATURES, FEATURES } from '../src/features.js';
import { CARD_IDS, MVP_PANEL_IDS } from '../src/layout/model.js';

describe('MVP settings navigation', () => {
  it('exposes only timer, appearance, local vision and data sections', () => {
    expect(MVP_SETTINGS_TABS.map(({ id }) => id)).toEqual(['timer', 'appearance', 'vision', 'data']);
  });

  it('offers the supported timer precision choices', () => {
    expect(MVP_DECIMAL_OPTIONS).toEqual([['2', '0.01 s'], ['3', '0.001 s']]);
  });

  it('moves saved virtual and smart-cube input modes back to the timer', () => {
    expect(withDefaults({ inputMode: 'virtual' } as never).inputMode).toBe('timer');
    expect(withDefaults({ inputMode: 'smartcube' } as never).inputMode).toBe('timer');
    expect(withDefaults({ inputMode: 'typing' }).inputMode).toBe('typing');
  });

  it('keeps only local solve recording as an optional MVP feature and drops retired widget flags', () => {
    expect(FEATURES.map(({ id }) => id)).toEqual(['camera']);
    expect(DEFAULT_FEATURES).toEqual({ camera: false });
    expect(withDefaults({ features: { camera: true, preview: true, chart: true, histogram: true, clock: true } as never }).features).toEqual({ camera: true });
  });

  it('keeps only core timer panels and the local recording panel', () => {
    expect(MVP_PANEL_IDS).toEqual(['timer', 'scramble', 'stats', 'times', 'camera']);
    expect(CARD_IDS).toEqual(['camera', 'preview']);
  });
});
