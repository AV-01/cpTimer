import type { Orientation } from '../cube3d/pov.js';
import type { Settings } from '../data/settings.js';

export type CameraCalibration = NonNullable<Settings['povCalibration']>;

/** Prefer the device which actually opened over a possibly absent or stale preference. */
export function effectiveCameraId(stream: MediaStream | null, preferred?: string | null): string | undefined {
  let active: string | undefined;
  try { active = stream?.getVideoTracks()[0]?.getSettings().deviceId; } catch { /* a track can be ending as its settings are read */ }
  return typeof active === 'string' && active.length > 0 ? active : preferred || undefined;
}

/** Return only the POV profile belonging to this effective input. */
export function cameraCalibrationFor(settings: Pick<Settings, 'povCalibration' | 'povCalibrations'>, deviceId?: string): CameraCalibration | undefined {
  if (!deviceId) return undefined;
  const profile = settings.povCalibrations?.[deviceId];
  if (profile?.deviceId === deviceId) return profile;
  return settings.povCalibration?.deviceId === deviceId ? settings.povCalibration : undefined;
}

/** Save under the calibrated device key without replacing profiles for other cameras. */
export function withCameraCalibration(
  profiles: Settings['povCalibrations'],
  calibration: { deviceId: string; transform: Orientation; savedAt: number },
): NonNullable<Settings['povCalibrations']> {
  return { ...profiles, [calibration.deviceId]: calibration };
}
