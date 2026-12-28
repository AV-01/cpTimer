import { normaliseVideoExport, type VideoExportOptions } from '../share/options.js';
import type { WideMoves } from '../notation.js';
import type { Orientation } from '../cube3d/pov.js';

export type OrientationColour = 'white' | 'yellow' | 'green' | 'blue' | 'red' | 'orange';
import { WCA_INSPECTION, type EventId, type TimerConfig } from '@cube/timer';
import { DEFAULT_APPEARANCE, type Appearance } from '../theme/themes.js';
import { normaliseInstalled, type InstalledTheme } from '../theme/themePackage.js';
import { isBlind } from '../events.js';
import { DEFAULT_FEATURES, type FeatureFlags } from '../features.js';
import type { LayoutTree, PanelId } from '../layout/model.js';
import { validAvatar } from '../insights/avatar.js';
import { DEFAULT_APPEARANCE_CUBE, normaliseCube, type CubeAppearance } from '../cube/appearance.js';
import { DEFAULT_WALLPAPER, normaliseWallpaper, type Wallpaper } from '../wallpaper/model.js';
import { TIMER_SIZES, optionsFor, withOptions, type StoredPanelOptions } from '../layout/panel-options.js';
import { DEFAULT_SOUNDS, normaliseSounds, type SoundSettings } from '../sound/sounds.js';

/** What the clock shows while it runs; 'tenths' is csTimer's default (updates every 0.1 s). */
export type RunningDisplay = 'full' | 'tenths' | 'seconds' | 'label' | 'hidden';
export type PreviewMode = '3D' | '2D';
export type InputMode = 'timer' | 'typing' | 'virtual' | 'smartcube';

/** Default hosted Modal GPU endpoint used when custom endpoints are hidden. */
export const DEFAULT_CLOUD_VISION_ENDPOINT = 'https://av-01--cptimer-vision-api-api.us-east.modal.run';

/** Opt-in remote Modal GPU endpoint running vision + CFOP analysis only. */
export interface CloudVisionSettings {
  enabled: boolean;
  endpoint: string;
  token?: string;
}

export interface Settings {
  /** Remembered video export options; normalised independently of the appearance. */
  videoExport?: VideoExportOptions;
  inspection: boolean;
  holdMs: number;
  /** Misfire guard: presses this soon after the start do not stop the timer. */
  minSolveMs: number;
  /** Older home of the timer panel's "while running" choice; the panel's own option wins once set. */
  runningDisplay: RunningDisplay;
  decimals: 2 | 3;
  inputMode: InputMode;
  preview: PreviewMode;
  features: FeatureFlags;
  appearance: Appearance;
  /** Themes installed from the marketplace or a package file; read through `normaliseInstalled`. */
  installedThemes?: InstalledTheme[];
  currentSessionId: string | null;
  /** The camera to record with (a MediaDevices deviceId); null = the browser's default. */
  cameraId: string | null;
  /** Reusable camera-to-eyes rotation, tied to the actual video input. */
  povCalibration?: { deviceId: string; transform: Orientation; savedAt: number };
  /** Per-camera POV profiles. The singular field above is retained for older settings and backups. */
  povCalibrations?: Record<string, { deviceId: string; transform: Orientation; savedAt: number }>;
  /** Check the scramble with browser-side WebGPU vision before 3×3 solves. */
  scrambleCheck?: boolean;
  /** Reconstruct filmed 3×3 solves (every move) after they finish with browser-side WebGPU vision. */
  videoReconstruct?: boolean;
  /** Optional opt-in cloud GPU (Modal) endpoint for vision + CFOP analysis on slow WebGPU devices. */
  cloudVision?: CloudVisionSettings;
  /**
   * How the solver holds the cube to start (colour on top, colour in front), for reconstructions; default
   * yellow up, blue toward the solver. This is a fallback when no per-solve Cuber POV has been set.
   */
  solvingOrientation?: { top: OrientationColour; front: OrientationColour };
  /** Wide turns written lowercase (r) or with a w (Rw); default lowercase. */
  wideMoves?: WideMoves;
  /** The player profile shown on the Insights page. */
  profile: { name: string; /** A 256 px square picture as a data URL (see insights/avatar.ts). */ avatar?: string };
  /** The timer screen's tiling layout; null = the default arrangement. Older stored shapes are ignored. */
  layout?: LayoutTree | null;
  /** Panels removed from the timer screen (the cards follow `features` instead). */
  hiddenPanels?: PanelId[];
  /** Sticker colours, body colour and 3D model, used wherever the cube is drawn; read through `normaliseCube`. */
  cube?: CubeAppearance;
  /** Colour, gradient, picture or animation behind the whole app; read through `normaliseWallpaper`. The picture itself lives in the `wallpapers` table and is not in backups. */
  wallpaper?: Wallpaper;
  /** Per-panel options (Configure… on a panel); read through `optionsFor`, which fixes anything invalid. */
  panelOptions?: StoredPanelOptions;
  /** Sound theme and which events make a sound; read through `normaliseSounds`. Off by default. */
  sounds?: SoundSettings;
  /** Plasma's "dark mode at night": one theme while the system is light, another while it is dark. */
  dayNight?: { enabled: boolean; light: string; dark: string };
  /** The cube in use per event (event id to cube id). */
  activeCube?: Record<string, string>;
  /** The scramble type per event (event id to type id); a missing entry means the official random-state scramble. */
  scrambleType?: Record<string, string>;
}

/** Defaults follow csTimer, which most cubers already know: no inspection, a 2D scramble picture. */
export const DEFAULT_SETTINGS: Settings = {
  inspection: false,
  holdMs: 300,
  minSolveMs: 0,
  runningDisplay: 'full',
  decimals: 2,
  inputMode: 'timer',
  preview: '2D',
  features: DEFAULT_FEATURES,
  appearance: DEFAULT_APPEARANCE,
  currentSessionId: null,
  cameraId: null,
  profile: { name: 'Cuber' },
  layout: null,
  hiddenPanels: [],
  panelOptions: {},
  cube: DEFAULT_APPEARANCE_CUBE,
  wallpaper: DEFAULT_WALLPAPER,
  activeCube: {},
  scrambleType: {},
  sounds: DEFAULT_SOUNDS,
  dayNight: { enabled: false, light: 'paper', dark: 'midnight' },
  cloudVision: { enabled: true, endpoint: DEFAULT_CLOUD_VISION_ENDPOINT },
};

/** Merges stored settings over the defaults, so settings added later get their default. */
export const withDefaults = (stored: Partial<Settings> | undefined): Settings => foldTimerScale({
  ...DEFAULT_SETTINGS,
  ...stored,
  // Preserve every supported input mode when restoring saved settings.
  inputMode: stored?.inputMode === 'typing' || stored?.inputMode === 'virtual' || stored?.inputMode === 'smartcube' ? stored.inputMode : 'timer',
  features: { ...DEFAULT_FEATURES, ...stored?.features, camera: stored?.features?.camera === true },
  appearance: { ...DEFAULT_APPEARANCE, ...stored?.appearance },
  profile: {
    name: typeof stored?.profile?.name === 'string' && stored.profile.name.trim() ? stored.profile.name : DEFAULT_SETTINGS.profile.name,
    ...(validAvatar(stored?.profile?.avatar) && { avatar: validAvatar(stored?.profile?.avatar) }),
  },
  cube: normaliseCube(stored?.cube),
  videoExport: normaliseVideoExport(stored?.videoExport),
  wallpaper: normaliseWallpaper(stored?.wallpaper),
  ...(stored?.cloudVision && typeof stored.cloudVision === 'object' && {
    cloudVision: {
      enabled: stored.cloudVision.enabled === true,
      endpoint: typeof stored.cloudVision.endpoint === 'string' && stored.cloudVision.endpoint.trim()
        ? stored.cloudVision.endpoint.trim()
        : DEFAULT_CLOUD_VISION_ENDPOINT,
      ...(typeof stored.cloudVision.token === 'string' && stored.cloudVision.token.trim()
        ? { token: stored.cloudVision.token.trim() } : {}),
    },
  }),
  installedThemes: normaliseInstalled(stored?.installedThemes),
  sounds: normaliseSounds(stored?.sounds),
  dayNight: normaliseDayNight(stored?.dayNight),
});

/**
 * The timer's size used to be set twice (Appearance, and the timer panel), the two multiplying. It now
 * lives on the panel only: an old Appearance size is folded into the panel's nearest size, once.
 */
function foldTimerScale(s: Settings): Settings {
  const scale = s.appearance.timerScale;
  if (typeof scale !== 'number' || scale === 1) return s;
  const timer = optionsFor('timer', s.panelOptions);
  const want = timer.size * scale;
  const size = TIMER_SIZES.reduce((best, n) => (Math.abs(n - want) < Math.abs(best - want) ? n : best));
  return { ...s, appearance: { ...s.appearance, timerScale: 1 }, panelOptions: withOptions(s.panelOptions, 'timer', { ...timer, size }) };
}

function normaliseDayNight(raw: unknown): Settings['dayNight'] {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    enabled: o.enabled === true,
    light: typeof o.light === 'string' ? o.light : 'paper',
    dark: typeof o.dark === 'string' ? o.dark : 'midnight',
  };
}

/** Blindfolded events never use inspection (WCA A1a). */
export const timerConfigOf = (s: Settings, event: EventId): TimerConfig => ({
  inspection: s.inspection && !isBlind(event) ? WCA_INSPECTION : null,
  holdMs: s.holdMs,
  minSolveMs: s.minSolveMs,
});
