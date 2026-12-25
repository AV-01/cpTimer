import { SOLVED_FACELETS, WCA_SCHEME, type FrameObservation } from '@cube/contracts';
import { applyMoves, ROTATIONS } from '@cube/engine';
import { CAM, type DecodeOutput } from './decode.js';
import { decodeRealVideo, type RealVideoOptions } from './realVideo.js';

type Quaternion = [number, number, number, number];
type Vector = [number, number, number];
type Observed = FrameObservation & { poseRvec?: Vector; orientationTrack?: { idx: number; cost: number[] } };
type FastDecode = (observations: FrameObservation[], scramble: string, options: RealVideoOptions) => DecodeOutput;

const SIDES = ['up', 'right', 'front', 'down', 'left', 'back'];
const LETTER: Record<string, string> = { W: 'U', R: 'R', G: 'F', Y: 'D', O: 'L', B: 'B' };
const NORMAL: Record<string, Vector> = { R: [1, 0, 0], U: [0, 1, 0], F: [0, 0, 1], L: [-1, 0, 0], D: [0, -1, 0], B: [0, 0, -1] };
const CENTRES = [4, 13, 22, 31, 40, 49];

function multiplyQuaternion(a: Quaternion, b: Quaternion): Quaternion {
  const [x, y, z, w] = a, [u, v, t, s] = b;
  return [w * u + x * s + y * t - z * v, w * v - x * t + y * s + z * u, w * t + x * v - y * u + z * s, w * s - x * u - y * v - z * t];
}

function quaternionFromBasis(x: Vector, y: Vector, z: Vector): Quaternion {
  const [a, d, g] = x, [b, e, h] = y, [c, f, i] = z;
  const trace = a + e + i;
  if (trace > 0) { const s = 2 * Math.sqrt(trace + 1); return [(h - f) / s, (c - g) / s, (d - b) / s, s / 4]; }
  if (a > e && a > i) { const s = 2 * Math.sqrt(1 + a - e - i); return [s / 4, (b + d) / s, (c + g) / s, (h - f) / s]; }
  if (e > i) { const s = 2 * Math.sqrt(1 + e - a - i); return [(b + d) / s, s / 4, (f + h) / s, (c - g) / s]; }
  const s = 2 * Math.sqrt(1 + i - a - e);
  return [(c + g) / s, (f + h) / s, s / 4, (d - b) / s];
}

const GRIPS = ROTATIONS.map(({ moves }) => {
  const facelets = applyMoves(SOLVED_FACELETS, moves);
  const axis = (colour: string) => NORMAL['URFDLB'[CENTRES.findIndex((index) => facelets[index] === colour)]!]!;
  return quaternionFromBasis(axis('R'), axis('U'), axis('F'));
});
const FROM_CV: Quaternion = [1, 0, 0, 0];
const TO_BODY: Quaternion = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
const angleDegrees = (a: Quaternion, b: Quaternion) => 2 * Math.acos(Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]))) * 180 / Math.PI;

function validPose(value: Vector | undefined): value is Vector {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

function centreReads(observation: Observed) {
  if (!observation.cubeFound) return [];
  return observation.sides.flatMap((side) => {
    const faceIndex = SIDES.indexOf(side.side), sticker = side.stickers[4];
    if (faceIndex < 0 || !sticker?.color || !(sticker.confidence > 0.58) || !LETTER[sticker.color]) return [];
    return [{ j: CENTRES[faceIndex]!, letter: LETTER[sticker.color]!, w: sticker.confidence * Math.max(0.18, Number.isFinite(side.view) ? side.view! : 0.6) * (observation.midTurn ? 0.68 : 1) }];
  });
}

function cameraGrips(vector: Vector | undefined): Quaternion[] | null {
  if (!validPose(vector)) return null;
  const length = Math.hypot(...vector), scale = length > 0 ? Math.sin(length / 2) / length : 0;
  const body = multiplyQuaternion(multiplyQuaternion(FROM_CV, [vector[0] * scale, vector[1] * scale, vector[2] * scale, Math.cos(length / 2)]), TO_BODY);
  return GRIPS.map((grip) => multiplyQuaternion(body, grip));
}

/** Weak pose evidence can be overridden by sticker fit; it is never a hard lock. */
export function withOrientationTrack(observations: readonly Observed[]): Observed[] {
  if (!observations.length || !observations.some((observation) => observation.cubeFound && validPose(observation.poseRvec))) return observations.slice();
  const count = observations.length, orientations = CAM.length;
  const back: Uint8Array[] = [], forwards: number[][] = [], emissions: number[][] = [], transitions: Float32Array[] = [];
  let previous = Array<number>(orientations).fill(0), previousPose: Quaternion[] | null = null;
  for (let t = 0; t < count; t++) {
    const observation = observations[t]!;
    const pose = observation.cubeFound ? cameraGrips(observation.poseRvec) : null;
    const dt = t ? Math.max(0, observation.tMs - observations[t - 1]!.tMs) : 33;
    const centres = centreReads(observation);
    const emission = CAM.map((permutation) => centres.reduce((score, centre) => score + (SOLVED_FACELETS[permutation[centre.j]!] === centre.letter ? 4 * centre.w : -3 * centre.w), 0));
    const transition = new Float32Array(orientations * orientations), predecessor = new Uint8Array(orientations), next: number[] = [];
    for (let j = 0; j < orientations; j++) {
      let best = -Infinity, bestPrevious = 0;
      for (let k = 0; k < orientations; k++) {
        let cost = 0;
        if (!pose || !previousPose) cost = k === j ? 0 : (pose || previousPose ? 0.6 : 1.4);
        else {
          const angle = angleDegrees(pose[j]!, previousPose[k]!);
          cost = 0.04 * Math.max(0, angle - dt * 0.52) + 0.09 * Math.max(0, angle - dt * 1.3 - 12);
        }
        transition[j * orientations + k] = cost;
        const candidate = previous[k]! - cost;
        if (candidate > best) { best = candidate; bestPrevious = k; }
      }
      next.push(best + emission[j]!);
      predecessor[j] = bestPrevious;
    }
    back.push(predecessor); forwards.push(next); emissions.push(emission); transitions.push(transition);
    previous = next; previousPose = pose;
  }

  let orientation = previous.indexOf(Math.max(...previous));
  const path: number[] = [];
  for (let t = count - 1; t >= 0; t--) { path[t] = orientation; orientation = back[t]![orientation]!; }
  let after = Array<number>(orientations).fill(0);
  const output = observations.slice();
  for (let t = count - 1; t >= 0; t--) {
    const scores = forwards[t]!.map((score, k) => score + after[k]!);
    const maximum = Math.max(...scores);
    output[t] = { ...observations[t]!, orientationTrack: { idx: path[t]!, cost: scores.map((score) => Math.min(14, (maximum - score) * 0.68)) } };
    const transition = transitions[t]!, emission = emissions[t]!;
    after = Array.from({ length: orientations }, (_, k) => Math.max(...after.map((score, j) => score + emission[j]! - transition[j * orientations + k]!)));
  }
  return output;
}

function windowFrames(observations: FrameObservation[], startMs?: number, stopMs?: number): FrameObservation[] {
  return observations.filter((observation) => Number.isFinite(observation.tMs)
    && (startMs === undefined || observation.tMs >= startMs - 60)
    && (stopMs === undefined || observation.tMs <= stopMs + 100));
}

function canUsePoseGuide(frames: FrameObservation[], wcaScheme: boolean, poseOrientations: boolean): boolean {
  const observations = frames as Observed[];
  const poseTimes = new Set(observations.filter((observation) => observation.cubeFound && validPose(observation.poseRvec)).map(({ tMs }) => tMs));
  return wcaScheme && poseOrientations && poseTimes.size >= 2 && observations.some((observation) => {
    if (observation.midTurn || !validPose(observation.poseRvec)) return false;
    const centres = centreReads(observation);
    return new Set(centres.map(({ j }) => j)).size >= 2 && new Set(centres.map(({ letter }) => letter)).size >= 2;
  });
}

/** Fast-footage two-pass decoder. */
export function decodeFastVideoWith(
  observations: FrameObservation[],
  scramble: string,
  options: RealVideoOptions = {},
  decode: FastDecode = decodeRealVideo,
): DecodeOutput {
  const frames = windowFrames(observations, options.startMs, options.stopMs);
  const hasStickerEvidence = (() => {
    let firstStickerMs: number | undefined;
    for (const observation of frames) {
      if (!observation.cubeFound || !observation.sides.some((side) => side.stickers.some((sticker, index) => index !== 4 && sticker.color && sticker.confidence > 0))) continue;
      if (firstStickerMs === undefined) firstStickerMs = observation.tMs;
      else if (observation.tMs !== firstStickerMs) return true;
    }
    return false;
  })();
  const scheme = options.scheme;
  const wcaScheme = !scheme || (Object.keys(WCA_SCHEME) as Array<keyof typeof WCA_SCHEME>).every((face) => scheme[face] === WCA_SCHEME[face]);
  const canGuide = hasStickerEvidence && canUsePoseGuide(frames, wcaScheme, options.poseOrientations !== false);
  const fastOptions: RealVideoOptions = {
    ...options,
    minTurnGapMs: 20,
    motionWeight: 0.65,
    moveCost: 2.5,
    faceFloor: 3,
    reorientCost: 2,
    lastLayer: false,
    poseOrientations: canGuide,
  };
  const guidedFrames = canGuide ? withOrientationTrack(frames as Observed[]) : frames;
  // Clean phone footage almost always decodes from raw turns; skip the two
  // colour-confusion passes on that common path and only pay for them when the
  // quick pass does not reach a solved replay.
  const primary = options.em === undefined
    ? (() => {
        const quick = decode(guidedFrames, scramble, { ...fastOptions, em: 0 });
        return quick.solved ? quick : decode(guidedFrames, scramble, fastOptions);
      })()
    : decode(guidedFrames, scramble, fastOptions);
  if (primary.solved) return { ...primary, log: [...primary.log, canGuide ? 'fast footage: pose-guided raw turns' : 'fast footage: unassisted raw turns'] };

  const fallback = decode(frames, scramble, { ...fastOptions, moveCost: 1.5, poseOrientations: false });
  if (fallback.solved) return { ...fallback, log: [...fallback.log, 'fast footage: unassisted raw turns'] };
  return { ...primary, log: [...primary.log, 'both fast-footage passes failed to end solved'] };
}

export function decodeFastVideo(observations: FrameObservation[], scramble: string, options: RealVideoOptions = {}): DecodeOutput {
  return decodeFastVideoWith(observations, scramble, options);
}
