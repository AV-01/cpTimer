import type { FrameObservation, TimedMove } from '@cube/contracts';
import { analyse, diagnose, stepCase, stepLabel, toSolveRecord } from '@cube/coach';
import { formatMove } from '@cube/engine';
import { decodeVideoRequest, type DecodeReply, type DecodeRequest } from '../../packages/app/src/camera/decode.worker.js';
import { randomTurns } from '../../packages/app/src/scramble/types.js';
import { letterboxRgba, paddedCropGeometry, paddedCropLetterboxRgba } from '../../packages/vision/src/model-image.js';
import { MODEL_CROP_SIDE, ModelObservationTracker } from '../../packages/vision/src/model-observation.js';
import { MovingTarget } from '../../packages/vision/src/model-target.js';
import { readCubeBoxes, readPoseOutput } from '../../packages/vision/src/model-tensors.js';

type Box = [number, number, number, number];
type ModelOutput = { data: Float32Array; dims: number[] };
type SolveOptions = Omit<DecodeRequest, 'observations' | 'startMs'>;
type AcceptedSolve = Extract<DecodeReply, { ok: true }>;

export function summarizeSolve(scramble: string, totalMs: number, result: AcceptedSolve) {
  const timed: TimedMove[] = result.moves.map(({ move, tMs, rotation }) => {
    const endMs = rotation && tMs < 0 ? -1 : Math.max(0, Math.round(tMs));
    return { move, startMs: rotation ? endMs : Math.max(0, endMs - 80), endMs, confidence: .9 };
  });
  const penalty = result.finish ?? 'OK';
  const record = toSolveRecord({ id: 'native', scramble, timeMs: totalMs, finishedAt: 0, penalty,
    reconstruction: { source: 'video', moves: timed } });
  if (!result.solved || !record.solved || !record.moves.length) return null;
  const analysis = analyse(record);
  const diagnosis = diagnose(record, analysis);
  const groups = analysis.splits.map(() => [] as string[]);
  let phase = 0;
  for (const { move, endMs } of record.moves) {
    while (phase + 1 < groups.length && endMs > analysis.splits[phase]!.endMs) phase++;
    groups[phase]?.push(formatMove(move));
  }
  return {
    moves: timed.map(({ move, startMs, endMs }) => ({ move: formatMove(move), startMs, endMs })),
    phases: analysis.splits.map((s, i) => ({ label: stepLabel(s), caseName: stepCase(s),
      durationMs: s.endMs - s.startMs, moveCount: s.moveCount, algorithm: groups[i]!.join(' ') })),
    tips: [...analysis.insights, ...diagnosis.findings.map(f => ({ title: f.short, detail: f.message }))],
    totalMs, penalty: result.finish,
  };
}

function observedSolvedFinish(observations: readonly FrameObservation[], stopMs: number): boolean {
  // A search may append a legal turn that solves the scramble even when the
  // video never shows that turn. Require separate, clear finish evidence.
  let confirmations = 0;
  let previous = -Infinity;
  for (const frame of observations) {
    if (frame.tMs < stopMs - 250 || frame.tMs > stopMs + 1000 || frame.tMs <= previous
        || !frame.cubeFound || frame.midTurn || frame.motion?.some(m => m.confidence > .5)) continue;
    const colors = new Set<string>();
    let contradictions = 0;
    for (const { stickers } of frame.sides) {
      const center = stickers[4];
      if (!center?.color || center.confidence < .65) continue;
      let visible = 0;
      for (const sticker of stickers) {
        if (!sticker.color || sticker.confidence < .65) continue;
        visible++;
        if (sticker.color !== center.color) contradictions++;
      }
      if (visible >= 5) colors.add(center.color);
    }
    if (colors.size < 2) continue;
    previous = frame.tMs;
    if (contradictions) confirmations = 0;
    else confirmations++;
  }
  return confirmations >= 2;
}

export function reconstruct(observations: FrameObservation[], options: SolveOptions) {
  if (!observedSolvedFinish(observations, options.stopMs)) return null;
  const result = decodeVideoRequest({ ...options, observations, startMs: 0 });
  if (!result.ok) throw new Error(result.error);
  return result.solved ? summarizeSolve(options.scramble, options.stopMs, result) : null;
}

// Keep native inference synchronous on the analysis queue. JS owns the existing
// crop/fit/decoder conventions; only the image and model tensors cross the bridge.
const bridge = globalThis as typeof globalThis & {
  __runCubeModel?: (input: Float32Array, edge: number) => ModelOutput | null;
  __fitTrace?: (info: unknown) => void;
  __cubeFast?: boolean;
  __cubeLines?: boolean;
  __cubeCapture?: boolean;
  CubeCore?: typeof CubeCore;
};
const tracker = new ModelObservationTracker();
const target = new MovingTarget();
const tensors = new Map<number, Float32Array>();
const unusedCrop = new Uint8ClampedArray(MODEL_CROP_SIDE * MODEL_CROP_SIDE * 4);
let observations: FrameObservation[] = [];
let lastBox: Box | null = null;
let sinceDetect = 0;

function infer(pixels: Uint8ClampedArray, edge: number): ModelOutput {
  const size = edge * edge;
  let tensor = tensors.get(edge);
  if (!tensor) {
    tensor = new Float32Array(3 * size);
    tensors.set(edge, tensor);
  }
  for (let i = 0, p = 0; i < size; i++, p += 4) {
    tensor[i] = pixels[p]! / 255;
    tensor[i + size] = pixels[p + 1]! / 255;
    tensor[i + 2 * size] = pixels[p + 2]! / 255;
  }
  const result = bridge.__runCubeModel?.(tensor, edge);
  if (!result) throw new Error(`The on-device ${edge}px model could not run.`);
  return result;
}

export const CubeCore = {
  scramble: () => randomTurns(Math.random, ['U', 'D', 'L', 'R', 'F', 'B'], 25),
  reset() {
    tracker.reset();
    target.reset();
    observations = [];
    lastBox = null;
    sinceDetect = 0;
  },
  observe(data: Uint8ClampedArray, width: number, height: number, frame: number, tMs: number): void {
    const image = { data, width, height };
    if (!lastBox || sinceDetect >= 4) {
      const detector = letterboxRgba(image, 640);
      const { data: raw, dims } = infer(detector.pixels, 640);
      const candidates = readCubeBoxes(raw, dims, detector.transform);
      lastBox = target.choose(data, width, height, candidates.map(c => ({ box: c.rect, score: c.score })));
      sinceDetect = 0;
    } else sinceDetect++;
    if (!lastBox) {
      observations.push(tracker.process({ frame, tMs, box: null, points: [] }).observation);
      return;
    }
    const box = lastBox;
    const roi = paddedCropLetterboxRgba(image, box, 256);
    const { data: raw, dims } = infer(roi.pixels, 256);
    const { points, landmarks } = readPoseOutput(raw, dims, roi.transform);
    const linesEnabled = bridge.__cubeLines === true;
    const cropPixels = linesEnabled
      ? paddedCropLetterboxRgba(image, box, MODEL_CROP_SIDE)
      : { ...paddedCropGeometry(image, box, MODEL_CROP_SIDE), pixels: unusedCrop };
    function position<P extends { x: number; y: number }>(p: P): P {
      const { scale, x, y } = cropPixels.transform;
      return { ...p, x: p.x * scale + x, y: p.y * scale + y };
    }
    const modelPoints = points.map(position);
    const modelLandmarks = landmarks.map(position);
    const cropTransform = [...cropPixels.origin, cropPixels.transform.scale, cropPixels.transform.x, cropPixels.transform.y] as [number, number, number, number, number];
    const { observation } = tracker.process({ frame, tMs, box, points: modelPoints,
      landmarks: modelLandmarks, rgba: cropPixels.pixels,
      cropTransform }, { fast: bridge.__cubeFast !== false, ...(linesEnabled ? {} : { lines: false }) });
    if (!observation.cubeFound) lastBox = null;
    observations.push(observation);
  },
  // Late starts, early ends and holes in capture coverage merit a dense scan of
  // the recorded video before attempting a potentially misleading solved replay.
  liveCoverage(stopMs: number): boolean {
    let previous = 0;
    let seen = 0;
    for (const frame of observations) {
      if (frame.tMs < -60 || frame.tMs > stopMs + 100 || !frame.cubeFound || !frame.sides.length) continue;
      if (frame.tMs - previous > 250) return false;
      previous = frame.tMs;
      seen++;
    }
    return seen >= 2 && stopMs - previous <= 250;
  },
  count: () => observations.length,
  solve(scramble: string, stopMs: number, top: string, front: string, standard: boolean, beam = 80): string {
    return JSON.stringify(reconstruct(observations, { scramble, stopMs, orientation: { top, front },
      preset: standard ? 'standard' : 'fast', ...(standard ? {} : { beam }) }));
  },
};
bridge.CubeCore = CubeCore;
