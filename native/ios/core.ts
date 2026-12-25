import { SOLVED_FACELETS, WCA_SCHEME, type Face, type FrameObservation, type TimedMove } from '@cube/contracts';
import { analyse, diagnose, stepCase, stepLabel, toSolveRecord } from '@cube/coach';
import { applyMoves, formatMove, parseAlg } from '@cube/engine';
import { CAM } from '@cube/decoder';
import { decodeVideoRequest, type DecodeReply, type DecodeRequest } from '../../packages/app/src/camera/decode.worker.js';
import { randomTurns } from '../../packages/app/src/scramble/types.js';
import { MODEL_CROP_SIDE, ModelObservationTracker } from '../../packages/vision/src/model-observation.js';
import { readPoseOutput } from '../../packages/vision/src/model-tensors.js';
import type { StickerPoint } from '../../packages/vision/src/weighted-stickers.js';
import type { GridLandmark } from '../../packages/vision/src/landmark-grid.js';

type FlowFeature = { x: number; y: number; confidence: number; color?: 'W' | 'Y' | 'O' | 'R' | 'B' | 'G'; kind?: 0 | 1 | 2 };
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
  const states = [applyMoves(SOLVED_FACELETS, parseAlg(scramble))];
  for (const { move } of timed) states.push(applyMoves(states[states.length - 1]!, [move]));
  return {
    states,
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

const bridge = globalThis as typeof globalThis & { CubeCore?: typeof CubeCore };
const tracker = new ModelObservationTracker();
const unusedCrop = new Uint8ClampedArray(MODEL_CROP_SIDE * MODEL_CROP_SIDE * 4);
let observations: FrameObservation[] = [];
let neuralCalls = 0, flowCalls = 0;
let fitTotalMs = 0, fitPeakMs = 0, fitCalls = 0, lastSearchMs = 0;
export const GUIDED_EDGE = 192;

function fitFeatures(features: FlowFeature[], frame: number, tMs: number) {
  const start = performance.now();
  const scale = MODEL_CROP_SIDE / GUIDED_EDGE;
  const points: StickerPoint[] = [];
  const landmarks: GridLandmark[] = [];
  for (const feature of features) {
    if (!Number.isFinite(feature.x) || !Number.isFinite(feature.y) ||
        feature.x < 0 || feature.y < 0 || feature.x >= GUIDED_EDGE || feature.y >= GUIDED_EDGE ||
        !Number.isFinite(feature.confidence) || feature.confidence < 0 || feature.confidence > 1) {
      throw new Error('Invalid flow feature coordinates or confidence');
    }
    const p = { x: feature.x * scale, y: feature.y * scale, confidence: feature.confidence };
    if (feature.color !== undefined && feature.kind === undefined && ['W','Y','O','R','B','G'].includes(feature.color)) {
      points.push({ ...p, color: feature.color });
    } else if (feature.color === undefined && (feature.kind === 0 || feature.kind === 1 || feature.kind === 2)) {
      landmarks.push({ ...p, kind: feature.kind });
    } else throw new Error('Invalid flow feature color or kind');
  }
  const { observation } = tracker.process({ frame, tMs, box: [0, 0, GUIDED_EDGE, GUIDED_EDGE],
    points, landmarks, rgba: unusedCrop, cropTransform: [0, 0, scale, 0, 0] }, { fast: true, lines: false });
  // A failed flow fit and its same-frame neural recovery are one measurement,
  // never two independent confirmations of a solved finish.
  if (observations.at(-1)?.tMs === tMs) observations[observations.length - 1] = observation;
  else observations.push(observation);
  const elapsed = performance.now() - start;
  fitTotalMs += elapsed; fitPeakMs = Math.max(fitPeakMs, elapsed); fitCalls++;
  return observation.cubeFound && observation.sides.some(s =>
    s.stickers.filter(p => p.color && p.confidence >= .5).length >= 4);
}

function missingRanges(stopMs: number): [number, number][] {
  const times = observations.map(o => o.tMs).filter(t => Number.isFinite(t) && t >= 0 && t <= stopMs)
    .sort((a, b) => a - b);
  if (!times.length) return [[0, stopMs]];
  const ranges: [number, number][] = [];
  let previous = times[0]!;
  if (previous > 250) ranges.push([0, previous - 1]);
  for (const t of times.slice(1)) {
    if (t - previous > 250) ranges.push([previous + 1, t - 1]);
    previous = t;
  }
  if (stopMs - previous > 250) ranges.push([previous + 1, stopMs]);
  return ranges;
}

export const CubeCore = {
  scramble: () => randomTurns(Math.random, ['U', 'D', 'L', 'R', 'F', 'B'], 25),
  preview: (scramble: string) => applyMoves(SOLVED_FACELETS, parseAlg(scramble)),
  reset() {
    tracker.reset();
    observations = [];
    lastAttempt = null;
    neuralCalls = flowCalls = 0;
    fitTotalMs = fitPeakMs = fitCalls = lastSearchMs = 0;
  },
  observeNeural(rawBase64: string, dims: number[], frame: number, tMs: number): string {
    const binary = atob(rawBase64);
    if (binary.length % 4) throw new Error('Invalid model output bytes');
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    const { points, landmarks } = readPoseOutput(new Float32Array(bytes.buffer), dims,
      { scale: 1, x: 0, y: 0, width: GUIDED_EDGE, height: GUIDED_EDGE });
    const features: FlowFeature[] = [...points, ...landmarks];
    fitFeatures(features, frame, tMs);
    neuralCalls++;
    return JSON.stringify(features);
  },
  observeFlow(features: FlowFeature[], frame: number, tMs: number): boolean {
    const usable = fitFeatures(features, frame, tMs);
    flowCalls++;
    return usable;
  },
  beginRepair() { tracker.reset(); },
  endRepair() {
    observations.sort((a, b) => a.tMs - b.tMs);
    observations = observations.filter((o, i) => i === 0 || o.tMs !== observations[i - 1]!.tMs);
    tracker.reset();
  },
  missingRanges: (stopMs: number) => JSON.stringify(missingRanges(stopMs)),
  liveCoverage: (stopMs: number) => missingRanges(stopMs).length === 0,
  count: () => observations.length,
  observationSnapshot: () => JSON.stringify(observations),
  diagnostics: (stopMs: number) => JSON.stringify({ ...reconstructionDiagnostics(observations, stopMs),
    profile: 'lower-half-flow-webkit-192', detectorCalls: 0, poseCalls: neuralCalls, flowCalls,
    fitting: { calls: fitCalls, meanMs: fitCalls ? fitTotalMs / fitCalls : 0, maxMs: fitPeakMs },
    lastSearchMs, attempt: lastAttempt }),
  solve(scramble: string, stopMs: number, top: string, front: string, standard: boolean, beam = 80): string {
    const start = performance.now();
    try {
      return JSON.stringify(reconstruct(observations, { scramble, stopMs, orientation: { top, front },
        preset: standard ? 'standard' : 'fast', ...(standard ? {} : { beam }) }));
    } finally { lastSearchMs = performance.now() - start; }
  },
};
bridge.CubeCore = CubeCore;
