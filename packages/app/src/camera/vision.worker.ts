/**
 * Runs the two cube models, frame preprocessing and temporal tracking off the
 * page's main thread. Safari keeps WebGPU bind groups until GC; keeping this
 * work in a dedicated worker also matches how the upstream detector runs on
 * iPhone.
 */
import type * as OrtModule from 'onnxruntime-web/webgpu';
import type { FrameObservation } from '@cube/contracts';
import { ModelObservationTracker, MODEL_CROP_SIDE } from '../../../vision/src/model-observation.js';
import { readCubeBoxes, readPoseOutput } from '../../../vision/src/model-tensors.js';
import { letterboxRgba, paddedCropLetterboxRgba } from '../../../vision/src/model-image.js';
import { MovingTarget } from '../../../vision/src/model-target.js';
import { STOCK_MODELS, STOCK_MODELS_FP16, downloadVerifiedModel, type StockModel } from './model-download.js';
import { requestWebGpuAdapter } from './webgpu-diagnostics.js';

type Backend = 'webgpu' | 'wasm';
type BrowserOrt = typeof OrtModule;
type Session = OrtModule.InferenceSession;
type Box = [number, number, number, number];

interface ProgressRequest {
  type: 'progress';
  modelName: string;
  fraction: number;
  attempt: number;
  source: 'network' | 'cache';
}
type WorkerRequest =
  | { id: number; type: 'init'; mode: 'video' | 'live' }
  | { id: number; type: 'frame'; image: { width: number; height: number; buffer: ArrayBuffer }; frameIndex: number; tMs: number }
  | { id: number; type: 'release' };
type WorkerResponse =
  | ProgressRequest
  | { type: 'log'; message: string }
  | { type: 'ready'; id: number; backend: Backend; webgpuError?: string }
  | { type: 'observation'; id: number; observation: FrameObservation }
  | { type: 'released'; id: number }
  | { type: 'error'; id: number; message: string };

interface CachedInput {
  channels: Float32Array;
  tensor: InstanceType<BrowserOrt['Tensor']>;
}

interface LoadedModels {
  ort: BrowserOrt;
  box: Session;
  pose: Session;
  backend: Backend;
  webgpuError?: string;
  inputs: Map<number, CachedInput>;
  release: () => Promise<void>;
}

const scope = self as unknown as {
  onmessage: (event: MessageEvent<WorkerRequest>) => void;
  postMessage: (message: WorkerResponse) => void;
};
const post = (message: WorkerResponse) => scope.postMessage(message);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadOrtRuntime(backend: Backend, adapter: GPUAdapter | null): Promise<BrowserOrt> {
  // Keep the JS loader paired with its matching WASM binaries. Bundling its
  // Emscripten worker through Vite changes how it resolves the runtime ABI.
  const runtimeRoot = new URL(`${import.meta.env.BASE_URL}vendor/ort/`, self.location.origin).href;
  const runtimeEntry = runtimeRoot + (backend === 'webgpu'
    ? 'ort.webgpu.bundle.min.mjs'
    : 'ort.wasm.bundle.min.mjs');
  const ort = await import(/* @vite-ignore */ runtimeEntry) as BrowserOrt;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = runtimeRoot;
  if (backend === 'webgpu' && adapter) ort.env.webgpu.adapter = adapter;
  return ort;
}

function sessionOptions(provider: Backend) {
  const options: Record<string, unknown> = {
    executionProviders: [provider],
    graphOptimizationLevel: 'all',
  };
  if (provider === 'webgpu') {
    // Safari's WebContext can keep WebAssembly memory for the lifetime of the
    // page. Avoid constant folding copying large initializers into that heap.
    options.extra = { optimization: { disable_specified_optimizers: 'ConstantFolding' } };
    options.storageBufferCacheMode = 'simple';
    options.uniformBufferCacheMode = 'simple';
    options.defaultBufferCacheMode = 'simple';
  }
  return options as unknown as OrtModule.InferenceSession.SessionOptions;
}

async function warmup(ort: BrowserOrt, session: Session, edge: number): Promise<void> {
  const input = new ort.Tensor('float32', new Float32Array(3 * edge * edge), [1, 3, edge, edge]);
  try {
    const outputs = await session.run({ [session.inputNames[0]!]: input });
    for (const output of Object.values(outputs)) output.dispose();
  } finally {
    input.dispose();
  }
}

async function loadProvider(
  provider: Backend,
  adapter: GPUAdapter | null,
  progress: (modelName: string, fraction: number, attempt: number, source: 'network' | 'cache') => void,
  stock: readonly StockModel[] = STOCK_MODELS,
): Promise<LoadedModels> {
  const ort = await loadOrtRuntime(provider, adapter);
  let bytes: Uint8Array | undefined = await downloadVerifiedModel(stock[0]!, (fraction, attempt, source) =>
    progress(stock[0]!.name, fraction, attempt, source));
  let box: Session;
  try {
    box = await ort.InferenceSession.create(bytes, sessionOptions(provider));
  } finally {
    bytes = undefined;
  }

  let pose: Session;
  try {
    bytes = await downloadVerifiedModel(stock[1]!, (fraction, attempt, source) =>
      progress(stock[1]!.name, fraction, attempt, source));
    pose = await ort.InferenceSession.create(bytes, sessionOptions(provider));
  } catch (error) {
    try { await box.release(); } finally { throw error; }
  } finally {
    bytes = undefined;
  }

  try {
    // Compile shaders and allocate steady-state buffers before the solve
    // window starts, so Safari's first-frame work cannot time out later.
    await warmup(ort, box, 640);
    await warmup(ort, pose, 256);
    const inputs = new Map<number, CachedInput>();
    return {
      ort, box, pose, backend: provider, inputs,
      release: async () => {
        for (const input of inputs.values()) input.tensor.dispose();
        inputs.clear();
        try { await pose.release(); } finally { await box.release(); }
      },
    };
  } catch (error) {
    try { await pose.release(); } finally { await box.release(); }
    throw error;
  }
}

async function loadModels(
  progress: (modelName: string, fraction: number, attempt: number, source: 'network' | 'cache') => void,
): Promise<LoadedModels> {
  let webgpuError: string | undefined;
  const { adapter, error: adapterError } = await requestWebGpuAdapter();
  if (adapter) {
    if (adapter.features.has('shader-f16')) {
      try {
        const models = await loadProvider('webgpu', adapter, progress, STOCK_MODELS_FP16);
        post({ type: 'log', message: 'Browser reconstruction worker: WebGPU fp16 ready.' });
        return models;
      } catch (error) {
        post({ type: 'log', message: `Browser reconstruction worker: WebGPU fp16 setup failed; trying fp32: ${errorMessage(error)}` });
      }
    }
    try {
      const models = await loadProvider('webgpu', adapter, progress, STOCK_MODELS);
      post({ type: 'log', message: 'Browser reconstruction worker: WebGPU ready.' });
      return models;
    } catch (error) {
      webgpuError = errorMessage(error);
      post({ type: 'log', message: `Browser reconstruction worker: WebGPU setup failed; falling back to CPU WASM: ${webgpuError}` });
    }
  } else if (adapterError) {
    webgpuError = adapterError;
    post({ type: 'log', message: `Browser reconstruction worker: WebGPU unavailable: ${adapterError}` });
  }
  const models = await loadProvider('wasm', null, progress);
  post({ type: 'log', message: 'Browser reconstruction worker: CPU WASM ready.' });
  return webgpuError ? { ...models, webgpuError } : models;
}

async function runModel<T>(
  models: LoadedModels,
  model: Session,
  pixels: Uint8ClampedArray,
  edge: number,
  decode: (data: Float32Array, dims: readonly number[]) => T,
): Promise<T> {
  const size = edge * edge;
  let input = models.inputs.get(edge);
  if (!input) {
    const channels = new Float32Array(3 * size);
    input = { channels, tensor: new models.ort.Tensor('float32', channels, [1, 3, edge, edge]) };
    models.inputs.set(edge, input);
  }
  const channels = input.channels;
  // RGBA interleaved -> RGB planar, normalized; reuse the tensor/buffer so each
  // frame does not allocate 5 MB for the detector plus 0.8 MB for pose.
  let r = 0, g = size, b = 2 * size;
  for (let src = 0; src < size * 4; src += 4) {
    channels[r++] = pixels[src]! / 255;
    channels[g++] = pixels[src + 1]! / 255;
    channels[b++] = pixels[src + 2]! / 255;
  }
  const outputs = await model.run({ [model.inputNames[0]!]: input.tensor });
  try {
    const output = outputs[model.outputNames[0]!];
    if (!(output?.data instanceof Float32Array)) throw new Error('Unexpected ONNX output type.');
    return decode(output.data, output.dims);
  } finally {
    for (const output of Object.values(outputs)) output.dispose();
  }
}

const video = {
  tracker: new ModelObservationTracker(),
  selector: new MovingTarget(),
  lastBox: null as Box | null,
  framesSinceDetect: 0,
};

const live = {
  tracker: new ModelObservationTracker(),
  previous: undefined as { rect: Box; energy: number } | undefined,
  previousPixels: undefined as Uint8ClampedArray | undefined,
};

function resetState(): void {
  video.tracker.reset();
  video.selector.reset();
  video.lastBox = null;
  video.framesSinceDetect = 0;
  live.tracker.reset();
  live.previous = undefined;
  live.previousPixels = undefined;
}

async function processVideoFrame(
  models: LoadedModels,
  image: { width: number; height: number; data: Uint8ClampedArray },
  frameIndex: number,
  tMs: number,
): Promise<FrameObservation> {
  const { width, height } = image;
  // The detector costs about as much as the pose model. Once a cube is
  // acquired, reuse its padded box for four frames and reacquire every fifth
  // frame (or immediately when the pose fit loses the cube). The 26% crop
  // margin absorbs normal hand/cube drift, while this cuts detector inference
  // by four-fifths and reduces WebGPU bind groups created per second on Safari.
  const detect = !video.lastBox || video.framesSinceDetect >= 4;
  let chosen: Box | null = video.lastBox;
  if (detect) {
    const d = letterboxRgba(image, 640);
    const boxes = await runModel(models, models.box, d.pixels, 640, (data, dims) => readCubeBoxes(data, dims, d.transform));
    chosen = video.selector.choose(image.data, width, height, boxes.map(({ rect, score }) => ({ box: rect, score })));
    video.framesSinceDetect = 0;
  } else {
    video.framesSinceDetect++;
  }
  if (!chosen) {
    video.lastBox = null;
    return video.tracker.process({ frame: frameIndex, tMs, box: null, points: [] }).observation;
  }
  video.lastBox = chosen;
  const [l, t, r, b] = chosen;
  const z = paddedCropLetterboxRgba(image, chosen, 256);
  const q = paddedCropLetterboxRgba(image, chosen, MODEL_CROP_SIDE);
  const { points, landmarks } = await runModel(models, models.pose, z.pixels, 256, (data, dims) => readPoseOutput(data, dims, z.transform));
  const position = <P extends { x: number; y: number }>(p: P): P => ({ ...p, x: p.x * q.transform.scale + q.transform.x, y: p.y * q.transform.scale + q.transform.y });
  const { observation } = video.tracker.process({
    frame: frameIndex, tMs, box: chosen, points: points.map(position), landmarks: landmarks.map(position),
    rgba: q.pixels, cropTransform: [...q.origin, q.transform.scale, q.transform.x, q.transform.y],
  });
  if (!observation.cubeFound) {
    video.lastBox = null;
    video.framesSinceDetect = 0;
  }
  const cameraObservation = observation as FrameObservation & { cubeBox?: { x: number; y: number; w: number; h: number } };
  cameraObservation.cubeBox = { x: l / width, y: t / height, w: (r - l) / width, h: (b - t) / height };
  return cameraObservation;
}

async function processLiveFrame(
  models: LoadedModels,
  image: { width: number; height: number; data: Uint8ClampedArray },
  frameIndex: number,
  tMs: number,
): Promise<FrameObservation> {
  const { width, height } = image;
  const d = letterboxRgba(image, 640);
  const boxes = await runModel(models, models.box, d.pixels, 640, (data, dims) => readCubeBoxes(data, dims, d.transform));
  const prior = live.previous;
  const before = live.previousPixels;
  const distance = (a: readonly number[], b: readonly number[]) => Math.hypot((a[0]! + a[2]!) - (b[0]! + b[2]!), (a[1]! + a[3]!) - (b[1]! + b[3]!)) / 2;
  const ranked = boxes.map((candidate) => {
    const [l, t, r, b] = candidate.rect;
    const w = r - l, h = b - t;
    const linked = Boolean(prior && distance(candidate.rect, prior.rect) < Math.max(w, h) * 0.7);
    let energy = 0;
    if (before) {
      for (let y = 1; y <= 6; y++) for (let x = 1; x <= 6; x++) {
        const lx = Math.min(639, Math.max(0, Math.round((l + w * x / 7) * d.transform.scale + d.transform.x)));
        const ly = Math.min(639, Math.max(0, Math.round((t + h * y / 7) * d.transform.scale + d.transform.y)));
        const offset = 4 * (ly * 640 + lx);
        for (let c = 0; c < 3; c++) energy += Math.abs(d.pixels[offset + c]! - before[offset + c]!);
      }
      energy /= 36 * 3 * 255;
    }
    const smoothed = linked && prior ? 0.55 * energy + 0.45 * prior.energy : energy;
    return { ...candidate, linked, energy: smoothed, value: candidate.score + Math.min(0.85, 4 * smoothed) + (linked ? 0.04 : 0) };
  });
  live.previousPixels = d.pixels;
  const chosen = ranked.sort((a, b) => b.value - a.value)[0];
  if (!chosen) {
    live.previous = undefined;
    return live.tracker.process({ frame: frameIndex, tMs, box: null, points: [] }).observation;
  }
  if (prior && !chosen.linked) live.tracker.reset();
  live.previous = { rect: chosen.rect, energy: chosen.energy };
  const [l, t, r, b] = chosen.rect;
  const z = paddedCropLetterboxRgba(image, chosen.rect, 256);
  const q = paddedCropLetterboxRgba(image, chosen.rect, MODEL_CROP_SIDE);
  const { points, landmarks } = await runModel(models, models.pose, z.pixels, 256, (data, dims) => readPoseOutput(data, dims, z.transform));
  const position = <P extends { x: number; y: number }>(p: P): P => ({ ...p, x: p.x * q.transform.scale + q.transform.x, y: p.y * q.transform.scale + q.transform.y });
  const processed = live.tracker.process({
    frame: frameIndex, tMs, box: chosen.rect, points: points.map(position), landmarks: landmarks.map(position),
    rgba: q.pixels, cropTransform: [...q.origin, q.transform.scale, q.transform.x, q.transform.y],
  });
  const cameraObservation = processed.observation as FrameObservation & { cubeBox?: { x: number; y: number; w: number; h: number } };
  cameraObservation.cubeBox = { x: l / width, y: t / height, w: (r - l) / width, h: (b - t) / height };
  return cameraObservation;
}

let models: LoadedModels | undefined;
let mode: 'video' | 'live' = 'video';
let work = Promise.resolve();

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  // Frames are posted one ahead of the consumer to overlap main-thread decode
  // and canvas extraction with GPU inference; the worker must still run them in
  // strict order because the tracker and model sessions are stateful.
  work = work.then(async () => {
    try {
      if (request.type === 'init') {
        mode = request.mode;
        models = await loadModels((modelName, fraction, attempt, source) =>
          post({ type: 'progress', modelName, fraction, attempt, source }));
        resetState();
        post({ type: 'ready', id: request.id, backend: models.backend, ...(models.webgpuError ? { webgpuError: models.webgpuError } : {}) });
        return;
      }
      if (!models) throw new Error('Vision worker has not been initialized.');
      if (request.type === 'frame') {
        const image = { width: request.image.width, height: request.image.height, data: new Uint8ClampedArray(request.image.buffer) };
        const observation = mode === 'video'
          ? await processVideoFrame(models, image, request.frameIndex, request.tMs)
          : await processLiveFrame(models, image, request.frameIndex, request.tMs);
        post({ type: 'observation', id: request.id, observation });
        return;
      }
      await models.release();
      models = undefined;
      post({ type: 'released', id: request.id });
    } catch (error) {
      post({ type: 'error', id: request.id, message: errorMessage(error) });
    }
  });
};
