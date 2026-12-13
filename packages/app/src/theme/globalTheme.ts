/**
 * Global themes, after KDE Plasma's: a theme bundles components (colours,
 * fonts, cube, wallpaper, sounds, layout, panel options), and applying it
 * offers "Appearance settings" (on) and "Layout" (off by default), with one
 * checkbox per component under More options. Everything here is pure: it
 * turns settings plus a choice into a settings patch, and a patch into the
 * snapshot that undoes it.
 */
import { CARD_FEATURE, PANEL_IDS, type FixedPanelId } from '../layout/model.js';
import { normaliseSounds } from '../sound/sounds.js';
import type { Settings } from '../data/settings.js';
import { readableOn, themeById, type Theme } from './themes.js';
import { PACKAGE_VERSION, type InstalledTheme, type ThemePackage } from './themePackage.js';
import { THEME_FILE_FORMAT } from './themeFile.js';
import type { ThemeExtras } from './themeExtras.js';

export const COMPONENTS = ['colours', 'fonts', 'cube', 'wallpaper', 'sounds', 'layout', 'panelOptions'] as const;
export type Component = (typeof COMPONENTS)[number];

export const COMPONENT_LABELS: Record<Component, string> = {
  colours: 'Colours',
  fonts: 'Fonts',
  cube: 'Cube colours',
  wallpaper: 'Wallpaper',
  sounds: 'Sounds',
  layout: 'Panel layout',
  panelOptions: 'Panel options',
};

export type Group = 'appearance' | 'layout';
export const GROUP_OF: Record<Component, Group> = {
  colours: 'appearance',
  fonts: 'appearance',
  cube: 'appearance',
  wallpaper: 'appearance',
  sounds: 'appearance',
  layout: 'layout',
  panelOptions: 'layout',
};
export const GROUP_LABELS: Record<Group, string> = { appearance: 'Appearance settings', layout: 'Layout' };

type AnyTheme = Theme & { extras?: ThemeExtras };

/** The components a theme provides, in display order. Colours always. */
export const componentsOf = (theme: AnyTheme): Component[] =>
  COMPONENTS.filter((c) => (c === 'colours' ? true : c === 'fonts' ? !!theme.fonts : !!theme.extras?.[c]));

/** Plasma's default selection: everything except layout. */
export const defaultSelection = (theme: AnyTheme): Component[] => componentsOf(theme).filter((c) => GROUP_OF[c] !== 'layout');

/** Whether picking this theme deserves the apply dialog (it brings more than colours and fonts). */
export const isGlobal = (theme: AnyTheme): boolean => componentsOf(theme).some((c) => c !== 'colours' && c !== 'fonts');

/** "Colours · Fonts · Layout": what a saved theme package contains. */
export const contentsLabel = (components: readonly Component[]): string => {
  const names = components.map((c) => (c === 'panelOptions' ? null : COMPONENT_LABELS[c].replace('Panel layout', 'Layout')));
  return names.filter(Boolean).join(' · ');
};

/** The panels a layout shows (the timer always), from the settings that decide it. */
export function shownPanels(s: Settings): FixedPanelId[] {
  const hidden = s.hiddenPanels ?? [];
  return PANEL_IDS.filter((id) => {
    if (id === 'timer' || id === 'camera') return true;
    const feature = CARD_FEATURE[id];
    return feature ? !!s.features[feature] : !hidden.includes(id);
  });
}

/** The settings patch that applies the chosen components of a theme. */
export function applyGlobalTheme(s: Settings, theme: AnyTheme, chosen: readonly Component[]): Partial<Settings> {
  const has = (c: Component) => chosen.includes(c) && componentsOf(theme).includes(c);
  const patch: Partial<Settings> = {};
  if (has('colours') || has('fonts')) {
    patch.appearance = {
      ...s.appearance,
      ...(has('colours') && { themeId: theme.id, accent: null, style: null, ...(theme.gradient !== undefined && { gradient: theme.gradient }) }),
      ...(has('fonts') && theme.fonts && { uiFont: theme.fonts.ui, timerFont: theme.fonts.timer, scrambleFont: theme.fonts.scramble }),
    };
  }
  const x = theme.extras ?? {};
  if (has('cube') && x.cube) patch.cube = x.cube;
  if (has('wallpaper') && x.wallpaper) patch.wallpaper = { ...x.wallpaper, ...(s.wallpaper?.image && { image: s.wallpaper.image }) };
  if (has('sounds') && x.sounds) patch.sounds = { ...normaliseSounds(s.sounds), ...x.sounds };
  if (has('layout') && x.layout) {
    const { tree, panels } = x.layout;
    patch.layout = tree;
    patch.hiddenPanels = (['scramble', 'stats', 'times'] as const).filter((id) => !panels.includes(id));
    // The camera stays as it is: turning it on asks for permission, so only the user does that.
    const features = { ...s.features };
    for (const [id, feature] of Object.entries(CARD_FEATURE)) if (feature && id !== 'camera') features[feature] = panels.includes(id as FixedPanelId);
    patch.features = features;
  }
  if (has('panelOptions') && x.panelOptions) patch.panelOptions = { ...s.panelOptions, ...x.panelOptions };
  return patch;
}

/** What `patch` will overwrite, to put back with Undo. */
export const undoFor = (s: Settings, patch: Partial<Settings>): Partial<Settings> =>
  Object.fromEntries(Object.keys(patch).map((k) => [k, s[k as keyof Settings]]));

/** A package id from a name: "My Theme!" → "my-theme". */
export const slug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'my-theme';

/** Plasma's "Save Current Theme…": the current setup's chosen components as a package. */
export function captureTheme(s: Settings, name: string, chosen: readonly Component[], installed: readonly InstalledTheme[] = []): ThemePackage {
  const theme = themeById(s.appearance.themeId, installed);
  const a = s.appearance;
  const colors = { ...theme.colors, ...(a.accent && { accent: a.accent, onAccent: readableOn(a.accent) }) };
  const style = a.style ?? theme.style;
  const extras: ThemeExtras = {};
  if (chosen.includes('cube') && s.cube) extras.cube = s.cube;
  if (chosen.includes('wallpaper') && s.wallpaper && s.wallpaper.kind !== 'image') {
    const { image: _image, ...w } = s.wallpaper;
    extras.wallpaper = w;
  }
  if (chosen.includes('sounds')) {
    const snd = normaliseSounds(s.sounds);
    extras.sounds = { theme: snd.theme, enabled: snd.enabled };
  }
  if (chosen.includes('layout')) extras.layout = { tree: s.layout ?? null, panels: shownPanels(s).filter((id) => id !== 'camera') };
  if (chosen.includes('panelOptions') && s.panelOptions && Object.keys(s.panelOptions).length) extras.panelOptions = s.panelOptions;
  const trimmed = name.trim().slice(0, 40) || 'My theme';
  return {
    format: THEME_FILE_FORMAT,
    version: PACKAGE_VERSION,
    id: slug(trimmed),
    name: trimmed,
    theme: {
      dark: theme.dark,
      ...(style && { style }),
      colors,
      ...(chosen.includes('fonts') && { fonts: { ui: a.uiFont, timer: a.timerFont, scramble: a.scrambleFont } }),
      gradient: a.gradient,
    },
    ...(Object.keys(extras).length && { extras }),
  };
}

/** The theme in use for this colour scheme, when day and night themes are on. */
export const dayNightTheme = (s: Settings, prefersDark: boolean): string | null => {
  const d = s.dayNight;
  return d?.enabled ? (prefersDark ? d.dark : d.light) : null;
};
