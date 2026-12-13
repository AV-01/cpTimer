import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withDefaults } from '../src/data/settings.js';
import {
  applyGlobalTheme,
  captureTheme,
  componentsOf,
  contentsLabel,
  dayNightTheme,
  defaultSelection,
  isGlobal,
  shownPanels,
  slug,
  undoFor,
} from '../src/theme/globalTheme.js';
import { parseCatalogue } from '../src/theme/marketplace.js';
import { installTheme, parseThemePackage } from '../src/theme/themePackage.js';
import { parseExtras } from '../src/theme/themeExtras.js';
import { themeById } from '../src/theme/themes.js';
import { audible, normaliseSounds, speaksCallouts, tonesFor, DEFAULT_SOUNDS } from '../src/sound/sounds.js';
import { optionsFor } from '../src/layout/panel-options.js';

const dir = join(__dirname, '..', 'public', 'themes');
const read = (file: string): Record<string, any> => JSON.parse(readFileSync(join(dir, file), 'utf8'));
const classicTheme = () => {
  const palette = read('cstimer-classic.json');
  return installTheme([], parseThemePackage({
    ...palette,
    extras: {
      wallpaper: { kind: 'none' },
      layout: { tree: null, panels: ['timer', 'scramble', 'stats', 'times', 'preview'] },
      panelOptions: { timer: { ...optionsFor('timer', {}), showHint: false } },
    },
  }))[0]!;
};

describe('global theme packages (v3)', () => {
  it('a user-authored package can supply layout and panel options as well as palette data', () => {
    const t = classicTheme();
    expect(componentsOf(t)).toEqual(['colours', 'fonts', 'wallpaper', 'layout', 'panelOptions']);
    expect(isGlobal(t)).toBe(true);
    expect(defaultSelection(t)).toEqual(['colours', 'fonts', 'wallpaper']);
    expect(t.extras?.layout?.panels).toEqual(['timer', 'scramble', 'stats', 'times', 'preview']);
    expect(contentsLabel(componentsOf(t))).toBe('Colours · Fonts · Wallpaper · Layout');
  });

  it('a colours-only theme is not global, and v2 files still read', () => {
    expect(isGlobal(themeById('midnight'))).toBe(false);
    const v2 = { ...read('cstimer-classic.json'), version: 2 };
    expect(parseThemePackage(v2).name).toBe('Aurora Dawn');
  });

  it('drops invalid extras one by one, never the theme; never a wallpaper picture', () => {
    const x = parseExtras({
      cube: 'nope',
      wallpaper: { kind: 'image', image: { id: 'x', fit: 'cover' } },
      sounds: { theme: 'not-a-theme' },
      layout: { tree: { kind: 'panel', id: 'evil' }, panels: ['stats', 'bogus'] },
      panelOptions: { timer: { running: 'warp', size: 1.2 }, nope: {} },
    });
    expect(x?.cube).toBeUndefined();
    expect(x?.wallpaper).toBeUndefined();
    expect(x?.sounds).toBeUndefined();
    expect(x?.layout).toEqual({ tree: null, panels: ['timer', 'stats'] });
    expect(x?.panelOptions?.timer).toEqual({ ...optionsFor('timer', {}), size: 1.2 });
    expect(parseExtras({ nothing: 1 })).toBeUndefined();
  });

  it('the catalogue lists what each package contains', () => {
    const entries = parseCatalogue(read('index.json'));
    expect(entries.find((e) => e.id === 'cstimer-classic')?.contains).toEqual(['colours', 'fonts']);
    expect(entries.find((e) => e.id === 'solarized-dark')?.contains).toEqual(['colours', 'fonts']);
    expect(parseCatalogue({ themes: [{ id: 'x', file: 'x.json', preview: { bg: '#000', panel: '#000', text: '#fff', accent: '#fff' } }] })[0]!.contains).toEqual(['colours']);
  });
});

describe('applying', () => {
  const base = withDefaults({ hiddenPanels: ['stats'], features: { chart: true, clock: true, camera: true } as never });

  it('appearance only (the default) leaves the layout alone', () => {
    const t = classicTheme();
    const patch = applyGlobalTheme(base, t, defaultSelection(t));
    expect(Object.keys(patch).sort()).toEqual(['appearance', 'wallpaper']);
    expect(patch.appearance).toMatchObject({ themeId: 'pkg:cstimer-classic', uiFont: 'inter', gradient: false, accent: null });
    expect(patch.wallpaper?.kind).toBe('none');
  });

  it('with layout: its panels, its options; the camera is never switched', () => {
    const t = classicTheme();
    const patch = applyGlobalTheme(base, t, ['layout', 'panelOptions']);
    expect(patch.appearance).toBeUndefined();
    expect(patch.hiddenPanels).toEqual([]);
    expect(patch.features).toMatchObject({ camera: true });
    expect(shownPanels(withDefaults(undefined))).toContain('camera');
    expect(withDefaults(undefined).features.camera).toBe(false);
    expect(patch.layout).toBeNull();
    expect(optionsFor('timer', patch.panelOptions).showHint).toBe(false);
    const after = { ...base, ...patch };
    expect(shownPanels(after).filter((id) => ['timer', 'scramble', 'stats', 'times', 'camera'].includes(id))).toEqual(['timer', 'scramble', 'stats', 'times', 'camera']);
  });

  it('only components the theme has, and undo restores exactly what was replaced', () => {
    const t = classicTheme();
    expect(applyGlobalTheme(base, t, ['cube', 'sounds'])).toEqual({});
    const patch = applyGlobalTheme(base, t, ['colours', 'layout']);
    const undo = undoFor(base, patch);
    expect({ ...base, ...patch, ...undo }).toEqual(base);
    // Fonts not chosen: the user's fonts stay.
    expect(patch.appearance?.uiFont).toBe(base.appearance.uiFont);
  });
});

describe('saving the current theme', () => {
  it('round-trips: save, install, apply everything, and the setup is the same', () => {
    const mine = withDefaults({
      appearance: { ...withDefaults({}).appearance, themeId: 'ember', accent: '#00aa55', uiFont: 'arial' },
      hiddenPanels: ['times'],
      sounds: { ...DEFAULT_SOUNDS, enabled: true, theme: 'arcade' },
      panelOptions: { timer: { ...optionsFor('timer', {}), size: 1.5 } },
    });
    const pkg = captureTheme(mine, 'My Ember!', ['colours', 'fonts', 'cube', 'wallpaper', 'sounds', 'layout', 'panelOptions']);
    expect(pkg.id).toBe('my-ember');
    const back = parseThemePackage(JSON.parse(JSON.stringify(pkg)));
    const theme = installTheme([], back)[0]!;
    const applied = { ...withDefaults({}), ...applyGlobalTheme(withDefaults({}), theme, componentsOf(theme)) };
    expect(applied.appearance).toMatchObject({ uiFont: 'arial', themeId: 'pkg:my-ember' });
    expect(theme.colors.accent).toBe('#00aa55');
    expect(applied.hiddenPanels).toEqual(['times']);
    expect(normaliseSounds(applied.sounds)).toMatchObject({ enabled: true, theme: 'arcade' });
    expect(optionsFor('timer', applied.panelOptions).size).toBe(1.5);
  });

  it('leaves out what was not ticked, and slugs names safely', () => {
    const pkg = captureTheme(withDefaults({}), 'x', ['colours']);
    expect(pkg.extras).toBeUndefined();
    expect(pkg.theme.fonts).toBeUndefined();
    expect(slug('  ../Évil Name  ')).toBe('vil-name');
    expect(slug('!!!')).toBe('my-theme');
  });
});

describe('day and night', () => {
  it('picks by the system scheme only when on', () => {
    const s = withDefaults({ dayNight: { enabled: true, light: 'paper', dark: 'midnight' } });
    expect(dayNightTheme(s, true)).toBe('midnight');
    expect(dayNightTheme(s, false)).toBe('paper');
    expect(dayNightTheme(withDefaults({}), false)).toBeNull();
  });
});

describe('sound themes', () => {
  it('default off; normalises junk; missing events fall back to the default theme', () => {
    expect(normaliseSounds(undefined)).toEqual(DEFAULT_SOUNDS);
    expect(normaliseSounds({ enabled: true, theme: 'nope', volume: 7, muted: ['timer-start', 'x'] })).toEqual({
      ...DEFAULT_SOUNDS,
      enabled: true,
      muted: ['timer-start'],
    });
    expect(tonesFor('inspection-only', 'timer-start')).toEqual([]);
    expect(tonesFor('soft', 'personal-best').length).toBe(3);
  });

  it('audible only when on and not muted; the preview plays anyway', () => {
    const on = { ...DEFAULT_SOUNDS, enabled: true, muted: ['timer-stop' as const] };
    expect(audible(DEFAULT_SOUNDS, 'timer-start')).toBe(false);
    expect(audible(DEFAULT_SOUNDS, 'timer-start', true)).toBe(true);
    expect(audible(on, 'timer-stop')).toBe(false);
    expect(audible(on, 'inspection-8s')).toBe(true);
    expect(audible({ ...on, theme: 'inspection-only' }, 'timer-start', true)).toBe(false);
  });

  it('the Voice theme speaks, and then the separate voice feature stays quiet; scramble events fall back to Beeps', () => {
    const voice = { ...DEFAULT_SOUNDS, enabled: true, theme: 'voice' };
    expect(tonesFor('voice', 'inspection-8s')).toEqual([{ say: '8 seconds' }]);
    expect(speaksCallouts(voice)).toBe(true);
    expect(speaksCallouts({ ...voice, muted: ['inspection-8s'] })).toBe(false);
    expect(speaksCallouts({ ...voice, theme: 'beeps' })).toBe(false);
    expect(tonesFor('soft', 'scramble-ok')).toEqual(tonesFor('beeps', 'scramble-ok'));
  });
});

describe('one timer size', () => {
  it('folds an old Appearance timer size into the timer panel, once', () => {
    const s = withDefaults({ appearance: { ...withDefaults({}).appearance, timerScale: 1.4 }, panelOptions: { timer: { ...optionsFor('timer', {}), size: 1.5 } } });
    expect(s.appearance.timerScale).toBe(1);
    expect(optionsFor('timer', s.panelOptions).size).toBe(2);
    expect(withDefaults(s)).toEqual(s);
  });
});
