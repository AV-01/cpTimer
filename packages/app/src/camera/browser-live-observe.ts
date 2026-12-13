import type { FrameObservation } from '@cube/contracts';
import { ModelObservationTracker, MODEL_CROP_SIDE } from '../../../vision/src/model-observation.js';
import { letterboxRgba, paddedCropLetterboxRgba } from '../../../vision/src/model-image.js';
import { readCubeBoxes, readPoseOutput } from '../../../vision/src/model-tensors.js';
import { loadBrowserModelSessions } from './browser-model-observe.js';

const DETECTOR_SIDE = 640;
const POSE_SIDE = 256;
type Box = { rect: [number, number, number, number]; score: number };

/** Live camera frames use the same pinned browser models, detector and temporal pose fitter as reconstruction. */
export async function createBrowserLiveObserver(
  progress: (name: string, fraction: number, attempt: number, source: 'network' | 'cache') => void = () => {},
): Promise<{ observe: (frame: ImageBitmap, tMs: number) => Promise<FrameObservation>; close: () => Promise<void> }> {
  const models = await loadBrowserModelSessions(progress);
  const { ort, box: detector, pose } = models;
  const tracker = new ModelObservationTracker();
  const raw = new OffscreenCanvas(1, 1);
  let frameIndex = 0;
  let previous: { rect: [number, number, number, number]; energy: number } | undefined;
  let previousPixels: Uint8ClampedArray | undefined;
  let closed = false;

  async function run<T>(model: typeof pose, pixels: Uint8ClampedArray, edge: number, decode: (data: Float32Array, dims: readonly number[]) => T): Promise<T> {
    const size = edge * edge;
    const channels = new Float32Array(3 * size);
    for (let i = 0; i < size; i++) for (let k = 0; k < 3; k++) channels[k * size + i] = pixels[4 * i + k]! / 255;
    const tensor = new ort.Tensor('float32', channels, [1, 3, edge, edge]);
    try {
      const outputs = await model.run({ [model.inputNames[0]!]: tensor });
      try {
        const output = outputs[model.outputNames[0]!];
        if (!(output?.data instanceof Float32Array)) throw new Error('Unexpected ONNX output type.');
        return decode(output.data, output.dims);
      } finally {
        for (const output of Object.values(outputs)) output.dispose();
      }
    } finally {
      tensor.dispose();
    }
  }

  return {
    async observe(source, tMs) {
      if (closed) throw new Error('Browser camera vision has stopped.');
      const width = source.width;
      const height = source.height;
      if (width < 16 || height < 16) throw new Error('The camera has not produced a usable frame yet.');
      if (raw.width !== width || raw.height !== height) { raw.width = width; raw.height = height; }
      const context = raw.getContext('2d', { willReadFrequently: true })!;
      context.drawImage(source, 0, 0, width, height);
      const image = { width, height, data: context.getImageData(0, 0, width, height).data };
      const d = letterboxRgba(image, DETECTOR_SIDE);
      const boxes = await run(detector, d.pixels, DETECTOR_SIDE, (data, dims) => readCubeBoxes(data, dims, d.transform));
      const before = previousPixels;
      const prior = previous;
      const distance = (a: number[], b: number[]) => Math.hypot((a[0]! + a[2]!) - (b[0]! + b[2]!), (a[1]! + a[3]!) - (b[1]! + b[3]!)) / 2;
      const ranked = boxes.map((candidate: Box) => {
        const [l, t, r, b] = candidate.rect;
        const w = r - l;
        const h = b - t;
        const linked = Boolean(prior && distance(candidate.rect, prior.rect) < Math.max(w, h) * 0.7);
        let energy = 0;
        if (before) {
          for (let y = 1; y <= 6; y++) for (let x = 1; x <= 6; x++) {
            const lx = Math.min(639, Math.max(0, Math.round((l + w * x / 7) * d.transform.scale + d.transform.x)));
            const ly = Math.min(639, Math.max(0, Math.round((t + h * y / 7) * d.transform.scale + d.transform.y)));
            const offset = 4 * (ly * DETECTOR_SIDE + lx);
            for (let c = 0; c < 3; c++) energy += Math.abs(d.pixels[offset + c]! - before[offset + c]!);
          }
          energy /= 36 * 3 * 255;
        }
        const smoothed = linked && prior ? 0.55 * energy + 0.45 * prior.energy : energy;
        return { ...candidate, linked, energy: smoothed, value: candidate.score + Math.min(0.85, 4 * smoothed) + (linked ? 0.04 : 0) };
      });
      previousPixels = d.pixels;
      const chosen = ranked.sort((a, b) => b.value - a.value)[0];
      const index = frameIndex++;
      if (!chosen) {
        previous = undefined;
        return tracker.process({ frame: index, tMs, box: null, points: [] }).observation;
      }
      if (prior && !chosen.linked) tracker.reset();
      previous = { rect: chosen.rect, energy: chosen.energy };
      const [l, t, r, b] = chosen.rect;
      const z = paddedCropLetterboxRgba(image, chosen.rect, POSE_SIDE);
      const q = paddedCropLetterboxRgba(image, chosen.rect, MODEL_CROP_SIDE);
      const { points, landmarks } = await run(pose, z.pixels, POSE_SIDE, (data, dims) => readPoseOutput(data, dims, z.transform));
      const position = <T extends { x: number; y: number }>(p: T): T => ({ ...p, x: p.x * q.transform.scale + q.transform.x, y: p.y * q.transform.scale + q.transform.y });
      const processed = tracker.process({
        frame: index,
        tMs,
        box: chosen.rect,
        points: points.map(position),
        landmarks: landmarks.map(position),
        rgba: q.pixels,
        cropTransform: [...q.origin, q.transform.scale, q.transform.x, q.transform.y],
      });
      const cameraObservation = processed.observation as FrameObservation & { cubeBox?: { x: number; y: number; w: number; h: number } };
      cameraObservation.cubeBox = { x: l / width, y: t / height, w: (r - l) / width, h: (b - t) / height };
      return cameraObservation;
    },
    async close() {
      if (closed) return;
      closed = true;
      tracker.reset();
      await models.release();
    },
  };
}
