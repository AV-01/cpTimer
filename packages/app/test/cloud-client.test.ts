import { describe, expect, it } from 'vitest';
import { activeCloudConfig, normaliseCloudEndpoint, normaliseCloudPenalty } from '../src/camera/cloud-client.js';
import { encodeFramesPack } from '../src/camera/cloud-frames.js';
import { DEFAULT_CLOUD_VISION_ENDPOINT, DEFAULT_SETTINGS, withDefaults } from '../src/data/settings.js';

describe('cloud vision client config', () => {
  it('accepts https URLs and loopback http URLs while trimming trailing slashes', () => {
    expect(normaliseCloudEndpoint('https://user--cptimer-vision-api-api.modal.run/')).toBe(
      'https://user--cptimer-vision-api-api.modal.run',
    );
    expect(normaliseCloudEndpoint('http://127.0.0.1:8000///')).toBe('http://127.0.0.1:8000');
    expect(normaliseCloudEndpoint('http://localhost:8000')).toBe('http://localhost:8000');
    expect(normaliseCloudEndpoint('http://example.com')).toBeNull();
    expect(normaliseCloudEndpoint('not-a-url')).toBeNull();
    expect(normaliseCloudEndpoint('   ')).toBeNull();
  });

  it('defaults to the hosted Modal endpoint and respects explicit opt-out', () => {
    expect(DEFAULT_SETTINGS.cloudVision).toEqual({
      enabled: true,
      endpoint: DEFAULT_CLOUD_VISION_ENDPOINT,
    });
    expect(withDefaults(undefined).cloudVision).toEqual({
      enabled: true,
      endpoint: DEFAULT_CLOUD_VISION_ENDPOINT,
    });
    expect(withDefaults({ cloudVision: { enabled: false, endpoint: '' } }).cloudVision).toEqual({
      enabled: false,
      endpoint: DEFAULT_CLOUD_VISION_ENDPOINT,
    });
    expect(activeCloudConfig(undefined)).toBeNull();
    expect(activeCloudConfig({ enabled: false, endpoint: 'https://a.modal.run' })).toBeNull();
    expect(activeCloudConfig({ enabled: true, endpoint: 'http://insecure.example' })).toBeNull();
    expect(activeCloudConfig({ enabled: true, endpoint: 'https://a.modal.run/', token: ' secret ' })).toEqual({
      endpoint: 'https://a.modal.run',
      token: 'secret',
    });
  });

  it('normalises valid penalties only', () => {
    expect(normaliseCloudPenalty('OK')).toBe('OK');
    expect(normaliseCloudPenalty('+2')).toBe('+2');
    expect(normaliseCloudPenalty('DNF')).toBe('DNF');
    expect(normaliseCloudPenalty('')).toBeNull();
    expect(normaliseCloudPenalty('bogus')).toBeNull();
  });

  it('encodes binary framesPack with little-endian count, timestamp, length, and bytes', async () => {
    const f1 = new Uint8Array([0xff, 0xd8, 0x01]);
    const f2 = new Uint8Array([0xff, 0xd8, 0x02, 0x03]);
    const blob = encodeFramesPack([
      { tMs: 123.5, bytes: f1 },
      { tMs: 173.5, bytes: f2 },
    ]);
    const buf = await blob.arrayBuffer();
    const view = new DataView(buf);
    expect(view.getUint32(0, true)).toBe(2);
    expect(view.getFloat64(4, true)).toBe(123.5);
    expect(view.getUint32(12, true)).toBe(3);
    expect(Array.from(new Uint8Array(buf, 16, 3))).toEqual([0xff, 0xd8, 0x01]);
    expect(view.getFloat64(19, true)).toBe(173.5);
    expect(view.getUint32(27, true)).toBe(4);
    expect(Array.from(new Uint8Array(buf, 31, 4))).toEqual([0xff, 0xd8, 0x02, 0x03]);
    expect(buf.byteLength).toBe(35);
  });
});
