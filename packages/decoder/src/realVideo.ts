/**
 * Decoding real camera video, as measured on the cubed-v1 captures (tools/realvideo): 99.2% of moves right
 * on the regular solves.
 *
 * On top of decodeObservations' search this adds a per-video colour-confusion loop (EM, no ground truth):
 * decode, measure on the decoded path's settled frames how often each true colour is read as each colour
 * (per viewing angle: steep faces misread more), turn every reading into a distribution over true colours,
 * and decode again with those. Lighting and camera vary per video; this learns them from the video itself.
 */
import { FACES, SOLVED_FACELETS, type ColorLabel, type FrameObservation, type Move, type MoveFamily } from '@cube/contracts';
import { applyMove, applyMoves, isRotation, multiply, parseAlg, ROTATIONS, statesEqual } from '@cube/engine';
import { f2lDoneIndex, fitLastLayer } from './lastLayerFit.js';
import { CAM, cameraMove, decodeObservations, type DecodeOptions, type DecodeOutput } from './decode.js';

/** Settings that did best on real video. */
/**
 * motionWeight: the vision server's turn cues (which layer is seen turning) make turns where they are seen cheaper.
 * Without them, a front-on video whose orange reads as red decoded its second pair with the wrong face.
 */
export const REAL_VIDEO_OPTIONS: DecodeOptions = { sameFaceGapMs: 250, minTurnGapMs: 60, wasteCost: 1.5, macros: false, reorientCost: 1, motionWeight: 1.5 };

export interface RealVideoOptions extends DecodeOptions {
  /** Colour-confusion rounds after the first decode (default 2). */
  em?: number;
  /** When the decode doesn't end solved, fit the last layer as whole algorithms (default true; see lastLayerFit.ts). */
  lastLayer?: boolean;
  /** The solver's own OLL / PLL algorithms, tried before the reference ones. */
  ownAlgs?: string[];
  /** Optional measured solver hold at F2L completion; alternatives still compete on footage. */
  lastLayerHold?: (out: DecodeOutput, f2lIndex: number) => number | undefined;
  /** The solve's start and stop (ms, same clock as the observations), e.g. from the timer's spacebar. */
  startMs?: number;
  stopMs?: number;
}

const LETTER: Record<ColorLabel, string> = { W: 'U', R: 'R', G: 'F', Y: 'D', O: 'L', B: 'B' };
const COLOUR: Record<string, ColorLabel> = { U: 'W', R: 'R', F: 'G', D: 'Y', L: 'O', B: 'B' };
const SIDES = ['up', 'right', 'front', 'down', 'left', 'back'];
const FL = 'URFDLB';
const VIEW_BINS = [0.5, 0.7];
const binOf = (v: number | undefined) => (v === undefined ? VIEW_BINS.length : VIEW_BINS.filter((b) => v >= b).length);
const viewOf = (s: unknown) => (s as { view?: number }).view;

/** P(read | true) per view bin (3 x 6 x 6), from frames that agree with the decoded path. */
export function confusionFrom(obs: FrameObservation[], d: DecodeOutput, settleMs = 170, prior = 2): number[][][] {
  const M = [0, 1, 2].map(() => [...FL].map((t) => [...FL].map((r) => (t === r ? 20 * prior : prior))));
  const times = d.moves.map((m) => m.tMs);
  const states = [d.states[0]!];
  for (const m of d.moves) states.push(applyMove(states.at(-1)!, m.move));
  let k = 0;
  for (const ob of obs) {
    while (k < times.length && times[k]! <= ob.tMs) k++;
    if (!ob.cubeFound || times.some((t) => Math.abs(t - ob.tMs) < settleMs)) continue;
    const st = states[k];
    if (!st) continue;
    const items: [number, string, number][] = [];
    for (const s of ob.sides) s.stickers.forEach((r, i) => { if (r.color && r.confidence > 0.8) items.push([SIDES.indexOf(s.side) * 9 + i, LETTER[r.color], binOf(viewOf(s))]); });
    let best = 0, bs = -1e9;
    for (let c = 0; c < 24; c++) {
      let sc = 0;
      for (const [j, l] of items) sc += st[CAM[c]![j]!] === l ? 1 : -1;
      if (sc > bs) { bs = sc; best = c; }
    }
    if (bs < 0.6 * items.length) continue; // mostly disagrees: the cube is being handled, not solved
    for (const [j, l, b] of items) M[Math.min(b, 2)]![FL.indexOf(st[CAM[best]![j]!]!)]![FL.indexOf(l)]!++;
  }
  return M.map((Mb) => Mb.map((row) => { const s = row.reduce((a, b) => a + b, 0); return row.map((x) => x / s); }));
}

/** Every reading becomes a distribution over true colours (`probs`), from the confusion and its confidence. */
export function withConfusion(obs: FrameObservation[], M: number[][][]): FrameObservation[] {
  return obs.map((ob) => ({
    ...ob,
    sides: ob.sides.map((s) => ({
      ...s,
      stickers: s.stickers.map((r) => {
        if (!r.color) return r;
        const Mb = M[Math.min(binOf(viewOf(s)), 2)]!;
        const ri = FL.indexOf(LETTER[r.color]);
        const lik = Mb.map((row) => row[ri]!), z = lik.reduce((a, b) => a + b, 0);
        const probs: Partial<Record<ColorLabel, number>> = {};
        [...FL].forEach((t, ti) => { probs[COLOUR[t]!] = (r.confidence * lik[ti]!) / z + (1 - r.confidence) / 6; });
        return { ...r, probs };
      }),
    })),
  }));
}

/**
 * Moves (fixed-frame face turns with times) of a solve filmed by an ordinary camera. With startMs/stopMs
 * only the solve is decoded (a little margin either side: the first turn can start as the key is released).
 */
export function decodeRealVideo(observations: FrameObservation[], scramble: string, opts: RealVideoOptions = {}): DecodeOutput {
  const { em = 2, startMs, stopMs, lastLayer = true, ownAlgs = [], lastLayerHold, ...rest } = opts;
  const o = { ...REAL_VIDEO_OPTIONS, ...rest };
  const obs = observations.filter((ob) => (startMs === undefined || ob.tMs >= startMs - 150) && (stopMs === undefined || ob.tMs <= stopMs + 300));
  let out = decodeObservations(obs, scramble, o);
  for (let i = 0; i < em; i++) out = decodeObservations(withConfusion(obs, confusionFrom(obs, out)), scramble, { ...o, soft: true });
  // The last layer is fitted as whole algorithms even when the turn-by-turn decode ends solved: hands hide
  // much of a fast last layer, so turn by turn it comes out as a plausible but wrong jumble.
  if (lastLayer) {
    const own = ownAlgs.flatMap((a) => { try { return [parseAlg(a)]; } catch { return []; } });
    const k = f2lDoneIndex(out);
    const grip = k > 0 ? gripsFor({ ...out, moves: out.moves.slice(0, k) }, obs, startMs ?? 0).moves.at(-1) ?? -1 : -1;
    // With the colour confusions this video's decode shows (orange read as red, say) as probabilities.
    // Scored on the plain readings: colour probabilities learnt from the decode (withConfusion) made one of two
    // test solves pick the wrong PLL, the timing cues decide better.
    const measured = k > 0 ? lastLayerHold?.(out, k) : undefined;
    out = fitLastLayer(out, obs, own, stopMs, measured ?? grip, Boolean(lastLayerHold)) ?? out;
  }
  return out;
}

/** Rotation moves taking the cube from being held as CAM[a] to CAM[b] (shortest), memoised. */
const ROT_BETWEEN = new Map<number, Move[]>();
export function rotationBetween(a: number, b: number): Move[] {
  const key = a * 24 + b;
  let hit = ROT_BETWEEN.get(key);
  if (!hit) {
    const target = ROTATIONS[b]!.state;
    const r = ROTATIONS.find((x) => statesEqual(multiply(ROTATIONS[a]!.state, x.state), target));
    if (!r) throw new Error('rotationBetween: no rotation');
    hit = r.moves;
    ROT_BETWEEN.set(key, hit);
  }
  return hit;
}

/**
 * The decoded solve as the solver did it, seen from the camera: first the rotation from the scramble's
 * orientation to how the cube was held when the solve began (an inspection move, tMs < startMs), then each
 * turn named as the solver turned it, with a rotation wherever the grip changed. `grips` (from gripsFor) is
 * the solver's grip; without it the decoder's own frame is used. Removing the
 * rotations gives back the decoded fixed-frame turns.
 */
const ALL_TURNS: Move[] = FACES.flatMap((family) => ([1, 2, -1] as const).map((amount) => ({ family, amount })));
const isSolvedFacelets = (f: string) => { for (let i = 0; i < 54; i++) if (f[i] !== f[i - (i % 9) + 4]) return false; return true; };

/**
 * The turn still needed when the timer stopped, if the cube was then one face turn from solved (an AUF left
 * undone: +2 under WCA rules), else null. `stopMs` is the timer stop on the recording's clock.
 *
 * The decoded times alone are not enough: a last AUF done just before the stop can be placed a frame or two
 * after it. So the frames of the last AUF_CHECK_MS before the stop must also show it: they must fit the
 * unsolved state better than the solved one by AUF_MARGIN (stickers, summed over frames).
 */
export function aufLeftAtStop(out: DecodeOutput, stopMs: number, observations: FrameObservation[] = []): Move | null {
  if (!out.solved || !out.moves.length) return null;
  const done = out.moves.filter((m) => m.tMs <= stopMs).length;
  if (done === out.moves.length) return null;
  const atStop = out.states[done]!;
  if (isSolvedFacelets(atStop)) return null;
  const turn = ALL_TURNS.find((m) => isSolvedFacelets(applyMove(atStop, m)));
  if (!turn) return null;
  const solvedState = applyMove(atStop, turn);
  let margin = 0;
  for (const o of observations) {
    if (!o.cubeFound || o.tMs > stopMs || o.tMs < stopMs - AUF_CHECK_MS) continue;
    const items: [number, string][] = [];
    for (const s of o.sides) s.stickers.forEach((r, i) => { if (r.color && r.confidence > 0.5) items.push([SIDE_INDEX[s.side]! * 9 + i, LETTER[r.color]!]); });
    const fit = (f: string) => { let b = -Infinity; for (let c = 0; c < 24; c++) { let v = 0; for (const [j, l] of items) v += f[CAM[c]![j]!] === l ? 1 : -1; b = Math.max(b, v); } return b; };
    margin += fit(atStop) - fit(solvedState);
  }
  return margin >= AUF_MARGIN ? turn : null;
}
const AUF_CHECK_MS = 300;
const AUF_MARGIN = 4;

const WIDE_WINDOW_MS = 85;
const WIDE_POV_GAP_MS = 220;
const WIDE_FAMILIES: MoveFamily[] = ['u', 'd', 'r', 'l', 'f', 'b'];
const QUANTITIES = [1, 2, -1] as const;
const WIDE_BY_EFFECT = new Map(WIDE_FAMILIES.flatMap(family => QUANTITIES.map(amount => {
  const move = { family, amount };
  return [applyMove(SOLVED_FACELETS, move), move] as const;
})));

const isSettledFrame = (frame: FrameObservation) => frame.cubeFound && !frame.midTurn &&
  frame.sides.some(side => side.stickers.some(sticker => sticker.color && sticker.confidence > 0.5));

function observedWideTurn(rotation: Move, face: Move, rotationMs: number, turnMs: number,
                          observations: readonly FrameObservation[], povOnlyGap = false): Move | undefined {
  if (!Number.isFinite(rotationMs) || !Number.isFinite(turnMs) ||
      rotationMs > turnMs || !FACES.includes(face.family as (typeof FACES)[number])) return undefined;
  const maxWindow = povOnlyGap ? WIDE_POV_GAP_MS : WIDE_WINDOW_MS;
  if (turnMs - rotationMs > maxWindow) return undefined;
  if (povOnlyGap) {
    // When the grip tracker only has a POV change (no separate regrip timestamp),
    // require exactly one settled pre-turn anchor inside the POV window (so no
    // settled intermediate frame separates rotation and turn).
    const preSettledCount = observations.filter(frame =>
      frame.tMs >= rotationMs - 20 && frame.tMs < turnMs &&
      turnMs - frame.tMs <= WIDE_POV_GAP_MS && isSettledFrame(frame)).length;
    if (preSettledCount !== 1) return undefined;
  } else if (observations.some(frame => frame.tMs > rotationMs && frame.tMs < turnMs && isSettledFrame(frame))) {
    // A clear intermediate frame is evidence for a separate regrip.
    return undefined;
  }
  // With no usable settled observation of the turn itself, keep the raw notation as well.
  if (!observations.some(frame => frame.tMs >= turnMs && frame.tMs <= turnMs + WIDE_WINDOW_MS && isSettledFrame(frame)))
    return undefined;
  return WIDE_BY_EFFECT.get(applyMoves(SOLVED_FACELETS, [rotation, face]));
}

export function cameraTimeline(out: DecodeOutput, startMs = 0, grips?: { start: number; moves: number[] }, regripAt?: (lo: number, hi: number, from: number, to: number) => number | undefined, observations: readonly FrameObservation[] = []): { move: Move; tMs: number; rotation: boolean }[] {
  const res: { move: Move; tMs: number; rotation: boolean }[] = [];
  if (!out.moves.length) return res;
  const ll = out.lastLayer;
  // A fitted last layer is written for its own hold (last layer on top), as the algorithm is written.
  const gripAt = (i: number) => (ll && i >= ll.from ? ll.view : grips?.moves[i] ?? out.moves[i]!.rot);
  let rot = ll && ll.from === 0 ? ll.view : grips?.start ?? gripAt(0);
  for (const m of rotationBetween(0, rot)) res.push({ move: m, tMs: startMs - 1, rotation: true });
  let prevT = startMs;
  let lastLayerEmitted = false;
  out.moves.forEach((m, i) => {
    const g = gripAt(i);
    const fitted = ll && i >= ll.from;
    const shown = !fitted && m.shown !== null ? m.shown ?? cameraMove(m.move, g) : undefined;
    if (g !== rot) {
      const measured = regripAt?.(prevT, m.tMs, rot, g);
      const t = measured ?? Math.max(prevT, m.tMs - 120);
      const changes = rotationBetween(rot, g);
      rot = g;
      if (shown && m.shown === undefined && t >= startMs && changes.length === 1 &&
          (measured !== undefined || m.rot === g)) {
        const wide = observedWideTurn(changes[0]!, shown, measured !== undefined ? t : prevT, m.tMs, observations, measured === undefined);
        if (wide) {
          res.push({ move: wide, tMs: m.tMs, rotation: false });
          prevT = m.tMs;
          return;
        }
      }
      for (const r of changes) res.push({ move: r, tMs: t, rotation: true });
    }
    if (ll && i >= ll.from) {
      if (!lastLayerEmitted) {
        ll.shown.forEach((move, j) => res.push({ move, tMs: ll.shownTimes[j]!, rotation: isRotation(move) }));
        lastLayerEmitted = true;
      }
      prevT = m.tMs;
      return;
    }
    if (shown) res.push({ move: shown, tMs: m.tMs, rotation: isRotation(shown) });
    prevT = m.tMs;
  });
  if (ll && !lastLayerEmitted) ll.shown.forEach((move, j) => res.push({ move, tMs: ll.shownTimes[j]!, rotation: isRotation(move) }));
  return mergeRepeats(res);
}

/**
 * Merges back-to-back turns of the same layer (L L is L2, D2 D2 is nothing). A solver almost never does
 * that; in a decode it is one turn read twice, or a turn and its undo around a blurred frame.
 */
export function mergeRepeats<T extends { move: Move; tMs: number; rotation: boolean }>(timeline: T[]): T[] {
  const out: T[] = [];
  for (const x of timeline) {
    const prev = out.at(-1);
    if (prev && !x.rotation && !prev.rotation && prev.move.family === x.move.family) {
      const q = (((prev.move.amount === -1 ? 3 : prev.move.amount) + (x.move.amount === -1 ? 3 : x.move.amount)) % 4) as 0 | 1 | 2 | 3;
      out.pop();
      if (q) out.push({ ...x, move: { family: x.move.family, amount: q === 3 ? -1 : q } });
      continue;
    }
    out.push(x);
  }
  return out;
}

const SIDE_INDEX: Record<string, number> = { up: 0, right: 1, front: 2, down: 3, left: 4, back: 5 };

/** The grip (index into ROTATIONS / CAM) with fixed face `up` on top and `front` in front, or -1. */
export function gripIndex(up: string, front: string): number {
  return GRIP_FACES.findIndex(([u, f]) => u === up && f === front);
}

const OPPOSITE: Record<string, string> = { U: 'D', D: 'U', R: 'L', L: 'R', F: 'B', B: 'F' };
const CROSS_EDGES: Record<string, [number, number][]> = {
  // [facelet on the cross face, facelet on the side next to it], U R F D L B = 0 9 18 27 36 45.
  U: [[1, 46], [3, 37], [5, 10], [7, 19]],
  D: [[28, 25], [30, 43], [32, 16], [34, 52]],
  F: [[19, 7], [21, 41], [23, 12], [25, 28]],
  B: [[46, 1], [48, 14], [50, 39], [52, 34]],
  R: [[10, 5], [12, 23], [14, 48], [16, 32]],
  L: [[37, 3], [39, 50], [41, 21], [43, 30]],
};
const centreOf = (f: string, i: number) => f[i - (i % 9) + 4];
/** The fixed face whose cross is solved first on the decoded path (the solver's cross colour), or null. */
export function crossFaceOf(out: DecodeOutput): string | null {
  for (const st of out.states) {
    for (const [face, edges] of Object.entries(CROSS_EDGES)) {
      if (edges.every(([a, b]) => st[a] === centreOf(st, a) && st[b] === centreOf(st, b))) return face;
    }
  }
  return null;
}

/**
 * The solver's starting grip from their orientation (fixed faces: U white, F green, R red, D yellow, L orange,
 * B blue). The cross colour, when known, decides the top (opposite the cross); the front is `front` if it
 * can be, else the first side that can.
 */
export function startGripFor(out: DecodeOutput, top: string, front: string): number {
  const cross = crossFaceOf(out);
  const up = cross ? OPPOSITE[cross]! : top;
  for (const f of [front, 'F', 'R', 'B', 'L', 'U', 'D']) {
    const g = gripIndex(up, f);
    if (g >= 0) return g;
  }
  return -1;
}
/** Fixed-frame face (letter) on top and in front for each of the 24 grips (ROTATIONS / CAM order). */
const GRIP_FACES = CAM.map((cam) => [FACES[Math.floor(cam[4]! / 9)]!, FACES[Math.floor(cam[22]! / 9)]!] as const);
/** How natural a turn is to make, by the face as the solver names it: speedsolving lives on R, U, L, D. */
const TURN_COST: Record<string, number> = { R: 0, U: 0, L: 0.3, D: 0.6, F: 1.2, B: 1.8 };
const GRIP = { upWeight: 2, frontWeight: 0.6, yCost: 2.5, tiltCost: 4, windowMs: 500 };

/**
 * The solver's grip (index into ROTATIONS / CAM) at the start and for each decoded move. The vision says,
 * per frame, which body side is on top and which faces the camera (observation `grip`); the top is reliable,
 * the front is not (the camera often sees the cube corner-on). So the grip sequence is chosen as a whole:
 * agree with the top seen, a little with the front seen, name the turns the way speedsolvers turn (R U L D
 * over F B), and rotate rarely.
 */
/**
 * `startGrip` (index into ROTATIONS / CAM, see gripIndex): how the solver held the cube at the start, when
 * known (their orientation setting, or from the cross colour); it then overrides the camera's guess.
 */
export function gripsFor(out: DecodeOutput, observations: FrameObservation[], startMs = 0, startGrip?: number, poseGripAt?: (tMs: number) => number | undefined): { start: number; moves: number[] } {
  // A fitted last layer is held as its algorithms are written; track the grip only up to it.
  const ll = out.lastLayer;
  if (ll) {
    const head = ll.from > 0 ? gripsFor({ ...out, moves: out.moves.slice(0, ll.from), lastLayer: undefined }, observations, startMs, startGrip, poseGripAt) : { start: ll.view, moves: [] };
    return { start: head.start, moves: [...head.moves, ...out.moves.slice(ll.from).map(() => ll.view)] };
  }
  const seen = observations.filter((o) => (o as { grip?: unknown }).grip);
  // Evidence for one moment: fixed faces seen on top / in front, given the decoder's body-to-fixed map `rot`.
  const evidence = (from: number, to: number, rot: number) => {
    const up = new Map<string, number>(), front = new Map<string, number>();
    let n = 0;
    for (const o of seen) {
      if (o.tMs < from || o.tMs > to) continue;
      const g = (o as unknown as { grip: { up: string; front: string } }).grip;
      const f = (side: string) => FACES[Math.floor(CAM[rot]![SIDE_INDEX[side]! * 9 + 4]! / 9)]!;
      up.set(f(g.up), (up.get(f(g.up)) ?? 0) + 1);
      front.set(f(g.front), (front.get(f(g.front)) ?? 0) + 1);
      n++;
    }
    return (grip: number) => {
      if (!n) return 0;
      const [u, fr] = GRIP_FACES[grip]!;
      return GRIP.upWeight * (1 - (up.get(u) ?? 0) / n) + GRIP.frontWeight * (1 - (front.get(fr) ?? 0) / n);
    };
  };
  // A y turn keeps the top; an x or z tilts the cube, which solvers do far less.
  const rotCost = (a: number, b: number) => rotationBetween(a, b).reduce((c, r) => c + (r.family === 'y' ? GRIP.yCost : GRIP.tiltCost) * (r.amount === 2 ? 1.5 : 1), 0);
  const startEvidence = evidence(startMs - GRIP.windowMs, startMs, out.moves[0]?.rot ?? 0);
  const steps = [{ cost: startGrip === undefined ? startEvidence : (g: number) => (g === startGrip ? 0 : 1e6), turn: null as Move | null }];
  let prevT = startMs;
  for (const m of out.moves) {
    const ev = evidence(Math.max(prevT, m.tMs - GRIP.windowMs), m.tMs, m.rot);
    const pose = poseGripAt?.(m.tMs);
    steps.push({ cost: (g) => (pose === undefined ? ev(g) : pose === g ? 0 : 8) + TURN_COST[cameraMove(m.move, g).family]!, turn: m.move });
    prevT = m.tMs;
  }
  // Viterbi over the 24 grips.
  let cost = Array.from({ length: 24 }, (_, g) => steps[0]!.cost(g));
  const back: number[][] = [];
  for (let i = 1; i < steps.length; i++) {
    const next: number[] = [], from: number[] = [];
    for (let g = 0; g < 24; g++) {
      let best = Infinity, arg = 0;
      for (let p = 0; p < 24; p++) { const c = cost[p]! + rotCost(p, g); if (c < best) { best = c; arg = p; } }
      next.push(best + steps[i]!.cost(g)); from.push(arg);
    }
    cost = next; back.push(from);
  }
  let g = cost.indexOf(Math.min(...cost));
  const path = [g];
  for (let i = back.length - 1; i >= 0; i--) { g = back[i]![g]!; path.push(g); }
  path.reverse();
  return { start: path[0]!, moves: path.slice(1) };
}
