/**
 * Optional features, switchable on the Plugins page (in the spirit of
 * Vencord). The base app is the timer, scramble, stats and times list;
 * everything here can be turned off to keep the screen calm.
 *
 * These are first-party and compiled in. Third-party plugins would need a
 * sandbox (iframe or worker with a narrow message API) before they can be
 * installed from a gallery, because a plugin running in the page could read
 * every solve and setting.
 */
export type FeatureId =
  | 'preview'
  | 'chart'
  | 'histogram'
  | 'clock'
  | 'camera'
  | 'bpa'
  | 'pbCelebration'
  | 'voiceCallouts'
  | 'wakeLock';

export interface FeatureDef {
  id: FeatureId;
  name: string;
  description: string;
  defaultOn: boolean;
}

export const FEATURES: readonly FeatureDef[] = [
  {
    id: 'preview',
    name: 'Scramble preview',
    description: 'A 3D or 2D view of the scrambled puzzle, so you can check your scramble.',
    defaultOn: false,
  },
  {
    id: 'chart',
    name: 'Trend chart',
    description: 'Your singles over time with rolling ao5 and ao12. Click a point to open that solve.',
    defaultOn: false,
  },
  {
    id: 'histogram',
    name: 'Distribution',
    description: 'How your times spread, in half-second buckets.',
    defaultOn: false,
  },
  {
    id: 'clock',
    name: 'Clock',
    description: 'The time of day, as a digital or an analog clock.',
    defaultOn: false,
  },
  {
    id: 'camera',
    name: 'Camera',
    description:
      'Films every solve from inspection to a moment after you stop, and keeps the clip with the solve to watch back frame by frame. Videos stay on this device.',
    defaultOn: false,
  },
  {
    id: 'bpa',
    name: 'BPA / WPA and target',
    description: 'Best and worst possible ao5 before the last solve, and the time you need for a new best ao5.',
    defaultOn: true,
  },
  {
    id: 'pbCelebration',
    name: 'PB celebration',
    description: 'A little burst when you set a personal best single, ao5 or ao12.',
    defaultOn: true,
  },
  {
    id: 'voiceCallouts',
    name: 'Inspection voice',
    description: 'Says "8 seconds" and "12 seconds" during inspection, like a WCA judge.',
    defaultOn: true,
  },
  {
    id: 'wakeLock',
    name: 'Keep screen awake',
    description: 'Stops your phone or laptop from dimming the screen during a session.',
    defaultOn: true,
  },
];

export type FeatureFlags = Record<FeatureId, boolean>;

export const DEFAULT_FEATURES = Object.fromEntries(FEATURES.map((f) => [f.id, f.defaultOn])) as FeatureFlags;
