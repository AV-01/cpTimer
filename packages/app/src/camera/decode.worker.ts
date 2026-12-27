/** Decodes a filmed solve's observations into moves off the main thread (it takes tens of seconds). */
import type { FrameObservation, Move } from '@cube/contracts';
import { applyMoves, isSolved } from '@cube/engine';
import { scrambledFacelets, type Penalty } from '@cube/timer';
import { cameraTimeline, startGripFor, decodeRealVideo, decodeFastVideo, gripsFor } from '@cube/decoder';
import { classifyFinish, FINISH_GRACE_MS } from './finish-penalty.js';
import { alignTrack, DEFAULT_START, gripPose, nearestGrip, poseAt, regripTime, type Orientation, type PoseSample } from '../cube3d/pov.js';
import { cameraPoseTrack, projectCuberTrack, solvePovTrack, stablePoseGrip } from './camera-pose-track.js';

export interface DecodeRequest {
  observations: FrameObservation[];
  scramble: string;
  startMs: number;
  stopMs: number;
  preset?: 'standard' | 'fast';
  /** Optional decode beam width; the fast native path uses a narrower beam. */
  beam?: number;
  /** The solver's own algorithms (OLL and PLL), tried first for the last layer. */
  ownAlgs?: string[];
  /** How the solver holds the cube to start, as fixed faces (U white, F green, R red, D yellow, L orange, B blue). */
  orientation?: { top: string; front: string };
  cuberPov?: Orientation;
  povTransform?: Orientation;
}

export type DecodeReply =
  | { ok: true; moves: { move: import('@cube/contracts').Move; tMs: number; rotation: boolean }[]; solved: boolean; cameraPoses: PoseSample[]; finish: Penalty | null; diagnostics: DecodeAttemptDiagnostics }
  | { ok: false; error: string };

export interface DecodeAttemptDiagnostics {
  preset: 'fast' | 'standard';
  solved: boolean;
  replaySolved: boolean;
  endStateSolved: boolean;
  decodedMoves: number;
  timelineMoves: number;
  rotations: number;
  score: number | null;
  lastLayer: string | null;
  frames: number;
  log: string[];
}

export function replayMovesSolve(scramble: string, moves: readonly Move[]): boolean {
  try { return isSolved(applyMoves(scrambledFacelets(scramble), moves)); }
  catch { return false; }
}

function startGrip(out: Parameters<typeof startGripFor>[0], o: DecodeRequest['orientation']): number | undefined {
  const g = startGripFor(out, o?.top ?? 'D', o?.front ?? 'B');
  return g >= 0 ? g : undefined;
}

export function decodeVideoRequest({ observations, scramble, startMs, stopMs, ownAlgs, orientation, cuberPov, povTransform, preset = 'standard', beam }: DecodeRequest): DecodeReply {
  try {
    // The Fast solve path mirrors standalone CLI: trim search observations,
    // but retain the full short tail for browser presentation and finish checks.
    const searchFrames = preset === 'fast'
      ? observations.filter((o) => o.tMs >= startMs - 60 && o.tMs <= stopMs + 100)
      : observations;
    const beamOption = beam === undefined ? {} : { beam };
    const out = preset === 'fast'
      ? decodeFastVideo(searchFrames, scramble, { startMs, stopMs, ownAlgs, ...beamOption })
      : decodeRealVideo(observations, scramble, { startMs, stopMs: stopMs + FINISH_GRACE_MS, ownAlgs, ...beamOption,
      lastLayerHold: (cuberPov || povTransform) ? (path, k) => {
        const t = path.moves[k - 1]!.tMs;
        const camera = cameraPoseTrack(observations, path, startMs, t + 220);
        const track = solvePovTrack(camera, cuberPov, povTransform);
        return stablePoseGrip(track, t - startMs + 120) ?? stablePoseGrip(track, t - startMs);
      } : undefined,
    });
    const cameraPoses = cameraPoseTrack(observations, out, startMs, stopMs + FINISH_GRACE_MS);
    const projected = povTransform ? projectCuberTrack(cameraPoses, povTransform) : [];
    const start = cuberPov ?? poseAt(projected, 0);
    const initial = start ? nearestGrip(start) : startGrip(out, orientation);
    const track = cuberPov ? alignTrack(cameraPoses, cuberPov) : povTransform ? projected
      : alignTrack(cameraPoses, initial === undefined ? DEFAULT_START : gripPose(initial));
    const grips = gripsFor(out, searchFrames, startMs, initial, track.length ? (t) => stablePoseGrip(track, t - startMs) : undefined);
    const moves = cameraTimeline(out, startMs, grips, (lo, hi, from, to) => {
      const t = regripTime(track, lo - startMs, hi - startMs, gripPose(from), gripPose(to));
      return t === undefined ? undefined : startMs + t;
    }, searchFrames);
    const beforeFinish = out.moves.filter((m) => m.tMs < stopMs - 300).length;
    const finish = classifyFinish(observations, stopMs, out.states.slice(beforeFinish));
    const replaySolved = replayMovesSolve(scramble, moves.map((m) => m.move));
    const endState = out.states.at(-1);
    const diagnostics: DecodeAttemptDiagnostics = {
      preset,
      solved: out.solved,
      replaySolved,
      endStateSolved: endState ? isSolved(endState) : false,
      decodedMoves: out.moves.length,
      timelineMoves: moves.length,
      rotations: moves.filter((m) => m.rotation).length,
      score: Number.isFinite(out.score) ? out.score : null,
      lastLayer: out.lastLayer ? `${out.lastLayer.oll} / ${out.lastLayer.pll}` : null,
      frames: searchFrames.length,
      log: out.log.slice(-24),
    };
    return { ok: true, moves, cameraPoses, solved: out.solved && replaySolved, finish, diagnostics };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

if (typeof self !== 'undefined') self.onmessage = (e: MessageEvent<DecodeRequest>) => self.postMessage(decodeVideoRequest(e.data));
