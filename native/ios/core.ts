import { SOLVED_FACELETS, WCA_SCHEME, type Face, type FrameObservation, type TimedMove } from '@cube/contracts';
import { analyse, diagnose, stepCase, stepLabel, toSolveRecord } from '@cube/coach';
import { applyMoves, formatMove, parseAlg } from '@cube/engine';
import { CAM } from '@cube/decoder';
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

const SIDES = ['up', 'right', 'front', 'down', 'left', 'back'];
let lastAttempt: Record<string, unknown> | null = null;

function finishRead(frame: FrameObservation) {
  const items: [number, string][] = [];
  let uniform = false;
  let contradiction = false;
  for (const side of frame.sides) {
    const index = SIDES.indexOf(side.side);
    if (index < 0) continue;
    const center = side.stickers[4];
    let visible = 0;
    for (const [i, sticker] of side.stickers.entries()) {
      if (!sticker.color || sticker.confidence < .65) continue;
      const face = (Object.keys(WCA_SCHEME) as Face[]).find(f => WCA_SCHEME[f] === sticker.color);
      if (face) items.push([index * 9 + i, face]);
      if (!center?.color || center.confidence < .65) continue;
      visible++;
      if (sticker.color !== center.color) contradiction = true;
    }
    if (center?.color && center.confidence >= .65 && visible >= 5) uniform = true;
  }
  return { items, uniform, contradiction };
}

function finishEvidence(observations: readonly FrameObservation[], stopMs: number, previousState?: string, lastTurnMs = 0) {
  let confirmations = 0;
  let firstMs: number | null = null;
  let lastMs: number | null = null;
  let contradictions = 0;
  let previous = -Infinity;
  // A solved cube may be set down well before Stop. Follow the terminal observed
  // state instead of a wall-clock window; later turns/contradictions revoke it.
  for (const frame of observations) {
    if (!Number.isFinite(frame.tMs) || frame.tMs < 0 || frame.tMs > stopMs + 1000 || frame.tMs <= previous) continue;
    previous = frame.tMs;
    // Stop ends the timed solve. The grace recording can add missing finish
    // evidence, but setting down/picking up the cube afterward must not revoke
    // a finish already witnessed before Stop's small timestamp tolerance.
    if (confirmations >= 2 && frame.tMs > stopMs + 100) break;
    if (frame.midTurn || frame.motion?.some(m => m.confidence > .5)) {
      confirmations = 0; firstMs = lastMs = null;
      continue;
    }
    if (!frame.cubeFound) continue;
    const read = finishRead(frame);
    if (read.contradiction) {
      contradictions++;
      confirmations = 0; firstMs = lastMs = null;
      continue;
    }
    if (!read.uniform || frame.tMs < lastTurnMs) continue;
    if (previousState) {
      // Side names are CAMERA slots, not fixed cube faces. Compare under the
      // decoder's CAM permutations, with centers anchoring each allowed view.
      // One visible face suffices only when it actually distinguishes the last
      // observed turn from the penultimate state. Uniform hidden-face guesses do not.
      const possible = CAM.filter(perm => read.items.every(([i, face]) => SOLVED_FACELETS[perm[i]!] === face));
      if (!possible.length || possible.some(perm => read.items.filter(([i, face]) =>
        i % 9 !== 4 && previousState[perm[i]!] !== face).length < 2)) continue;
    }
    if (firstMs === null) firstMs = frame.tMs;
    lastMs = frame.tMs;
    confirmations++;
  }
  return { confirmed: confirmations >= 2, confirmations, firstMs, lastMs, contradictions };
}

export function reconstructionDiagnostics(observations: readonly FrameObservation[], stopMs: number) {
  let found = 0, stickerFrames = 0, maxGapMs = 0;
  let firstMs: number | null = null, lastMs: number | null = null;
  for (const frame of observations) {
    if (!Number.isFinite(frame.tMs)) continue;
    if (firstMs === null) firstMs = frame.tMs;
    if (lastMs !== null) maxGapMs = Math.max(maxGapMs, frame.tMs - lastMs);
    lastMs = frame.tMs;
    if (frame.cubeFound) found++;
    if (frame.sides.some(s => s.stickers.some((s, i) => i !== 4 && s.color && s.confidence >= .65))) stickerFrames++;
  }
  return { frames: observations.length, cubeFoundFrames: found, stickerFrames, firstMs, lastMs, maxGapMs,
    stopMs, finish: finishEvidence(observations, stopMs) };
}

export function reconstruct(observations: FrameObservation[], options: SolveOptions) {
  lastAttempt = { preset: options.preset ?? 'standard', reason: 'finish-not-observed' };
  if (!finishEvidence(observations, options.stopMs).confirmed) return null;
  const sawUnsolved = observations.some(frame => {
    if (!frame.cubeFound || frame.midTurn || frame.tMs < 0 || frame.tMs > options.stopMs) return false;
    const { items } = finishRead(frame);
    const anchored = CAM.filter(perm => items.some(([i]) => i % 9 === 4)
      && items.every(([i, face]) => i % 9 !== 4 || SOLVED_FACELETS[perm[i]!] === face));
    return anchored.length > 0 && anchored.every(perm =>
      items.filter(([i, face]) => i % 9 !== 4 && SOLVED_FACELETS[perm[i]!] !== face).length >= 2);
  });
  if (!sawUnsolved) {
    lastAttempt = { ...lastAttempt, reason: 'unsolved-state-not-observed' };
    return null;
  }
  const result = decodeVideoRequest({ ...options, observations, startMs: 0 });
  if (!result.ok) {
    lastAttempt = { ...lastAttempt, reason: 'decoder-error', error: result.error };
    throw new Error(result.error);
  }
  lastAttempt = { ...lastAttempt, reason: 'replay-not-solved', decode: result.diagnostics };
  if (!result.solved) return null;
  const lastTurn = result.moves.findLastIndex(m => !m.rotation);
  if (lastTurn < 0) return null;
  const previousState = applyMoves(applyMoves(SOLVED_FACELETS, parseAlg(options.scramble)),
    result.moves.slice(0, lastTurn).map(m => m.move));
  // Timeline moves include whole-cube rotations for the solver's grip. Remove
  // that coordinate rotation before comparing fixed color labels in CAM.
  const canonical = CAM.find(perm => [4, 13, 22, 31, 40, 49].every(i => previousState[perm[i]!] === SOLVED_FACELETS[i]));
  if (!canonical) return null;
  const fixedPrevious = Array.from(canonical, i => previousState[i]).join('');
  const finish = finishEvidence(observations, options.stopMs, fixedPrevious, result.moves[lastTurn]!.tMs);
  lastAttempt = { ...lastAttempt, reason: finish.confirmed ? 'verified' : 'last-turn-not-observed', finish };
  return finish.confirmed ? summarizeSolve(options.scramble, options.stopMs, result) : null;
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
    lastAttempt = null;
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
  observationSnapshot: () => JSON.stringify(observations),
  diagnostics: (stopMs: number) => JSON.stringify({ ...reconstructionDiagnostics(observations, stopMs), attempt: lastAttempt }),
  solve(scramble: string, stopMs: number, top: string, front: string, standard: boolean, beam = 80): string {
    return JSON.stringify(reconstruct(observations, { scramble, stopMs, orientation: { top, front },
      preset: standard ? 'standard' : 'fast', ...(standard ? {} : { beam }) }));
  },
};
bridge.CubeCore = CubeCore;
