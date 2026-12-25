import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { STOCK_MODELS, STOCK_MODELS_FP16, downloadModels, downloadVerifiedModel, type StockModel } from '../src/camera/model-download.js';

const fixture = new TextEncoder().encode('model checkpoint test bytes');
const fixtureHash = createHash('sha256').update(fixture).digest('hex');
const testModel = {
  name: 'test.onnx',
  url: 'https://models.example.invalid/test.onnx',
  sha256: fixtureHash,
  bytes: fixture.length,
} as StockModel;

function response(bytes: Uint8Array, status = 200): Response {
  return new Response(new Blob([bytes.buffer as ArrayBuffer]), { status, headers: { 'content-length': String(bytes.length) } });
}

function modelFrom(text: string): { model: StockModel; bytes: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  return { bytes, model: { name: 'cache-test.onnx', url: 'https://models.example.invalid/cache-test.onnx', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length } };
}

const entries = new Map<string, Response>();
const testCache: Cache = {
  match: async (request) => entries.get(request instanceof Request ? request.url : String(request))?.clone(),
  put: async (request, value) => { entries.set(request instanceof Request ? request.url : String(request), value.clone()); },
  delete: async (request) => entries.delete(request instanceof Request ? request.url : String(request)),
} as Cache;

function enablePersistentCache(overrides: Partial<Cache> = {}): void {
  entries.clear();
  vi.stubGlobal('location', { origin: 'https://cptimer.example.test' });
  vi.stubGlobal('caches', { open: async () => ({ ...testCache, ...overrides }) });
}

describe('pinned model downloads', () => {
  it("pins the author's exact checkpoint URLs, byte lengths, and SHA-256 digests", () => {
    expect(STOCK_MODELS).toEqual([
      {
        name: 'cube-bbox-640.onnx',
        url: 'https://raw.githubusercontent.com/joongpa/magic-stew/c8f7f96a48b81e22f2e16a1b5c8764f6a132ce7f/docs/models/cube-bbox-640.eb8735b0c9b90b6e.onnx',
        sha256: 'eb8735b0c9b90b6eb2c8612681ad005bbdcc003b0f8c2a2f35d632e7eef17382',
        bytes: 11007731,
      },
      {
        name: 'cube-pose-256.onnx',
        url: 'https://raw.githubusercontent.com/joongpa/magic-stew/c8f7f96a48b81e22f2e16a1b5c8764f6a132ce7f/docs/models/cube-pose-256.98f290d60302d185.onnx',
        sha256: '98f290d60302d1855a38297072f2220569c73da6647f1b0b6540470a44e3a60b',
        bytes: 85013015,
      },
    ]);
  });

  it('pins the fp16 WebGPU variants and their verified byte lengths/digests', () => {
    expect(STOCK_MODELS_FP16).toEqual([
      {
        name: 'cube-bbox-640.fp16.onnx',
        url: '/models/cube-bbox-640.fp16.onnx',
        sha256: 'b9dd9b7a9093444cd18195c03545be4115d012c851b24ceb3b4b7f01c1b1eca7',
        bytes: 5846385,
      },
      {
        name: 'cube-pose-256.fp16.onnx',
        url: '/models/cube-pose-256.fp16.onnx',
        sha256: 'c2bd9ee048c634553a8bdc4eccacf96599e48b3fd8277079a38d8568180048d8',
        bytes: 42581266,
      },
    ]);
  });

  it('uses direct anonymous, uncached GETs and returns bytes only after integrity verification', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(fixture)).mockResolvedValueOnce(response(fixture));
    try {
      const [first, second] = await downloadModels([testModel, testModel]);
      expect(Array.from(first!)).toEqual(Array.from(fixture));
      expect(Array.from(second!)).toEqual(Array.from(fixture));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [url, options] of fetchMock.mock.calls) {
        expect(url).toBe(testModel.url);
        expect(options).toMatchObject({
          method: 'GET', cache: 'no-store', credentials: 'omit', mode: 'cors', redirect: 'error', referrerPolicy: 'no-referrer',
        });
      }
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('retries a failed response and reports progress with the attempt count', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('unavailable', { status: 503, statusText: 'Service Unavailable' })).mockResolvedValueOnce(response(fixture)).mockResolvedValueOnce(response(fixture));
    const progress: Array<[string, number, number]> = [];
    try {
      await expect(downloadModels([testModel, testModel], (name, fraction, attempt) => progress.push([name, fraction, attempt])))
        .resolves.toEqual([fixture, fixture]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(progress).toContainEqual(['test.onnx', 0, 2]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('rejects an incorrect byte length, retries, and gives a usable final error', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(new TextEncoder().encode('altered model')));
    try {
      await expect(downloadVerifiedModel(testModel)).rejects.toThrow(/test\.onnx.*after 3 attempts.*Incomplete download/);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('rejects a complete-length but corrupted checkpoint by SHA-256', async () => {
    const badModel = { ...testModel, sha256: '0'.repeat(64) };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(fixture));
    try {
      await expect(downloadVerifiedModel(badModel)).rejects.toThrow(/SHA-256 integrity check failed/);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('reuses validated bytes in-page and after a module reload without another upstream GET', async () => {
    enablePersistentCache();
    const { model, bytes } = modelFrom('persist across app reload');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(bytes));
    try {
      const first = await downloadVerifiedModel(model);
      const second = await downloadVerifiedModel(model);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(first).toEqual(bytes);
      expect(second).toEqual(bytes);

      vi.resetModules();
      const reloaded = await import('../src/camera/model-download.js');
      await expect(reloaded.downloadVerifiedModel(model)).resolves.toEqual(bytes);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllGlobals();
      entries.clear();
    }
  });

  it('deduplicates simultaneous same-page requests', async () => {
    enablePersistentCache();
    const { model, bytes } = modelFrom('one request for concurrent reconstructions');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return response(bytes);
    });
    try {
      const { downloadVerifiedModel: download } = await import('../src/camera/model-download.js');
      const [first, second] = await Promise.all([download(model), download(model)]);
      expect(first).toEqual(bytes);
      expect(second).toEqual(bytes);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllGlobals();
      entries.clear();
    }
  });

  it('discards a corrupt persistent entry and falls back to a verified upstream response', async () => {
    enablePersistentCache();
    const { model, bytes } = modelFrom('good checkpoint replaces corruption');
    const key = `https://cptimer.example.test/__cptimer_verified_models__/${model.sha256}`;
    entries.set(key, response(new Uint8Array(model.bytes).fill(0x41)));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(bytes));
    try {
      const { downloadVerifiedModel: download } = await import('../src/camera/model-download.js');
      await expect(download(model)).resolves.toEqual(bytes);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(entries.get(key)).toBeDefined();
      expect(new Uint8Array(await entries.get(key)!.arrayBuffer())).toEqual(bytes);
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllGlobals();
      entries.clear();
    }
  });

  it('continues with verified bytes when persistent storage is unavailable or over quota', async () => {
    const unavailable = modelFrom('storage unavailable');
    vi.stubGlobal('location', { origin: 'https://cptimer.example.test' });
    vi.stubGlobal('caches', { open: async () => { throw new Error('storage unavailable'); } });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(unavailable.bytes));
    try {
      const { downloadVerifiedModel: download } = await import('../src/camera/model-download.js');
      await expect(download(unavailable.model)).resolves.toEqual(unavailable.bytes);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllGlobals();
    }

    enablePersistentCache({ put: async () => { throw new DOMException('quota exceeded', 'QuotaExceededError'); } });
    const quota = modelFrom('quota exceeded but reconstruction continues');
    const quotaFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(quota.bytes));
    try {
      const { downloadVerifiedModel: download } = await import('../src/camera/model-download.js');
      await expect(download(quota.model)).resolves.toEqual(quota.bytes);
      expect(quotaFetch).toHaveBeenCalledTimes(1);
    } finally {
      quotaFetch.mockRestore();
      vi.unstubAllGlobals();
      entries.clear();
    }
  });

  it('never persists a partial or digest-invalid upstream response', async () => {
    enablePersistentCache();
    const { model } = modelFrom('valid bytes expected');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(new TextEncoder().encode('bad bytes')));
    try {
      const { downloadVerifiedModel: download } = await import('../src/camera/model-download.js');
      await expect(download(model)).rejects.toThrow(/after 3 attempts.*Incomplete download|after 3 attempts.*SHA-256 integrity check failed/);
      expect(entries.size).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      const digestMismatch = modelFrom('full-size but untrusted response');
      fetchMock.mockImplementation(async () => response(new Uint8Array(digestMismatch.model.bytes).fill(0x42)));
      await expect(download(digestMismatch.model)).rejects.toThrow(/after 3 attempts.*SHA-256 integrity check failed/);
      expect(entries.size).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(6);
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllGlobals();
      entries.clear();
    }
  });
});
