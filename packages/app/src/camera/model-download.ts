export const STOCK_MODELS = [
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
] as const;

/**
 * Half-precision (float16 weights, float32 I/O) variants of the same two
 * checkpoints, converted with onnxruntime.transformers.float16. WebGPU runs
 * these faster on GPUs advertising shader-f16; cpTimer falls back to the
 * original float32 checkpoints if WebGPU rejects them.
 */
export const STOCK_MODELS_FP16 = [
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
] as const;

export interface StockModel {
  name: string;
  url: string;
  sha256: string;
  bytes: number;
}
export type ModelDownloadProgress = (fraction: number, attempt: number, source: 'network' | 'cache') => void;
const MAX_ATTEMPTS = 3;
const MODEL_CACHE = 'cptimer-verified-models-v1';
const inFlightModels = new Map<string, Promise<Uint8Array>>();
let desktopModels: Promise<boolean> | undefined;

async function stockSource(model: StockModel): Promise<StockModel> {
  if (!import.meta.env.VITE_CPTIMER_DESKTOP || !model.url.startsWith('https://')) return model;
  desktopModels ??= fetch('/api/desktop/models').then(async response =>
    response.ok && (await response.json()).local === true).catch(() => false);
  return await desktopModels ? { ...model, url: `/desktop-models/${model.name}` } : model;
}

function cacheRequest(sha256: string): Request | null {
  if (typeof caches === 'undefined' || typeof location === 'undefined') return null;
  try { return new Request(`${location.origin}/__cptimer_verified_models__/${sha256}`); } catch { return null; }
}

async function cachedModel(model: StockModel): Promise<Uint8Array | null> {
  const request = cacheRequest(model.sha256);
  if (!request) return null;
  let cache: Cache;
  try { cache = await caches.open(MODEL_CACHE); } catch { return null; }
  let response: Response | undefined;
  try { response = (await cache.match(request)) ?? undefined; } catch { return null; }
  if (!response) return null;
  try {
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength === model.bytes && await matchesSha256(data, model.sha256)) return data;
  } catch { /* A corrupt or unreadable entry is discarded below. */ }
  try { await cache.delete(request); } catch { /* Fall back to the pinned upstream. */ }
  return null;
}

async function storeModel(model: StockModel, data: Uint8Array): Promise<void> {
  const request = cacheRequest(model.sha256);
  if (!request) return;
  try {
    const cache = await caches.open(MODEL_CACHE);
    await cache.put(request, new Response(data.buffer as ArrayBuffer, {
      headers: { 'Content-Type': 'application/octet-stream' },
    }));
  } catch { /* Quota, private mode, or disabled storage must not block reconstruction. */ }
}

async function matchesSha256(data: Uint8Array, expected: string): Promise<boolean> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data.buffer as ArrayBuffer));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === expected;
}

export async function downloadVerifiedModel(
  model: StockModel,
  onProgress: ModelDownloadProgress = () => {},
): Promise<Uint8Array> {
  if (typeof location === 'undefined') return downloadFromUpstream(model, onProgress);
  const cacheKey = `${location.origin}:${model.sha256}`;
  const persisted = await cachedModel(model);
  if (persisted) {
    onProgress(1, 1, 'cache');
    return persisted;
  }

  const existing = inFlightModels.get(cacheKey);
  if (existing) {
    const data = await existing;
    onProgress(1, 1, 'cache');
    return data;
  }

  const download = stockSource(model).then(source => downloadFromUpstream(source, onProgress));
  inFlightModels.set(cacheKey, download);
  try {
    const data = await download;
    await storeModel(model, data);
    return data;
  } finally {
    inFlightModels.delete(cacheKey);
  }
}

async function downloadFromUpstream(
  model: StockModel,
  onProgress: ModelDownloadProgress,
): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    onProgress(0, attempt, 'network');
    try {
      const response = await fetch(model.url, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        mode: 'cors',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
      const expectedUrl = typeof location === 'undefined' ? model.url : new URL(model.url, location.href).href;
      if (response.url && response.url !== expectedUrl) throw new Error('The model source redirected to an unexpected URL.');
      const reader = response.body?.getReader();
      if (!reader) throw new Error('The model response did not include a readable body.');

      const data = new Uint8Array(model.bytes);
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (received + value.length > model.bytes) {
          await reader.cancel();
          throw new Error(`The response is larger than the expected ${model.bytes.toLocaleString()} bytes.`);
        }
        data.set(value, received);
        received += value.length;
        onProgress(Math.min(1, received / model.bytes), attempt, 'network');
      }
      if (received !== model.bytes) {
        throw new Error(`Incomplete download: received ${received.toLocaleString()} of ${model.bytes.toLocaleString()} bytes.`);
      }
      if (!(await matchesSha256(data, model.sha256))) throw new Error('SHA-256 integrity check failed; the downloaded checkpoint does not match the pinned model.');
      onProgress(1, attempt, 'network');
      return data;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 100));
    }
  }

  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Couldn't download ${model.name} from its pinned public source after ${MAX_ATTEMPTS} attempts. ${detail} Check your internet connection and retry reconstruction.`);
}

export async function downloadStockModels(
  onProgress: (modelName: string, fraction: number, attempt: number, source: 'network' | 'cache') => void = () => {},
): Promise<[Uint8Array, Uint8Array]> {
  const [box, pose] = await downloadModels(STOCK_MODELS, onProgress);
  return [box!, pose!];
}

export async function downloadModels(
  models: readonly StockModel[],
  onProgress: (modelName: string, fraction: number, attempt: number, source: 'network' | 'cache') => void = () => {},
): Promise<Uint8Array[]> {
  const downloaded: Uint8Array[] = [];
  for (const model of models) {
    downloaded.push(await downloadVerifiedModel(model, (fraction, attempt, source) => onProgress(model.name, fraction, attempt, source)));
  }
  return downloaded;
}
