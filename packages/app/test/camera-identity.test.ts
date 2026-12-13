import { expect, it } from 'vitest';
import { cameraCalibrationFor, effectiveCameraId, withCameraCalibration } from '../src/camera/camera-identity.js';
import type { Settings } from '../src/data/settings.js';

const calibration = (deviceId: string) => ({ deviceId, transform: [0, 0, 0, 1] as [number, number, number, number], savedAt: 1 });

it('uses the actual active track ID, including browser default, before a preference', () => {
  const stream = (deviceId: string) => ({ getVideoTracks: () => [{ getSettings: () => ({ deviceId }) }] }) as unknown as MediaStream;
  expect(effectiveCameraId(stream('physical-camera-2'), null)).toBe('physical-camera-2');
  expect(effectiveCameraId(stream('default'), 'stale-preference')).toBe('default');
  expect(effectiveCameraId(stream(''), 'preferred-camera')).toBe('preferred-camera');
  expect(effectiveCameraId(null, null)).toBeUndefined();
});

it('keeps separate per-device calibrations and reads the legacy single profile without replacing it', () => {
  const first = calibration('camera-a');
  const second = calibration('camera-b');
  const profiles = withCameraCalibration({ 'camera-a': first }, second);
  const settings = { povCalibration: first, povCalibrations: profiles } as Pick<Settings, 'povCalibration' | 'povCalibrations'>;
  expect(cameraCalibrationFor(settings, 'camera-a')).toBe(first);
  expect(cameraCalibrationFor(settings, 'camera-b')).toBe(second);
  expect(withCameraCalibration(profiles, calibration('camera-c'))).toEqual({
    'camera-a': first, 'camera-b': second, 'camera-c': calibration('camera-c'),
  });
  expect(cameraCalibrationFor({ povCalibration: first, povCalibrations: undefined }, 'camera-a')).toBe(first);
  expect(cameraCalibrationFor(settings, 'other')).toBeUndefined();
});
