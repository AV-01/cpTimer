import { describe, expect, it } from 'vitest';
import { activeCloudConfig, normaliseCloudEndpoint, normaliseCloudPenalty } from '../src/camera/cloud-client.js';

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

  it('returns active config only when explicitly enabled with a valid endpoint', () => {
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
});
