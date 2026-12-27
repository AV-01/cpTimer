import type { FrameObservation } from '@cube/contracts';
import { APP_VERSION } from '../version.js';

export type ReconstructionStage = 'start' | 'model' | 'backend' | 'reading' | 'decoding' | 'done' | 'failed';

const SIDE_ORDER = ['up', 'right', 'front', 'down', 'left', 'back'] as const;
const COLOUR_LETTER: Record<string, string> = { W: 'U', R: 'R', G: 'F', Y: 'D', O: 'L', B: 'B' };

export interface ObservationSample {
  tMs: number;
  cubeFound: boolean;
  midTurn: boolean;
  sides: Array<{ side: string; colours: string; view: number }>;
}

export interface ObservationDiagnostics {
  frames: number;
  cubeFound: number;
  withStickers: number;
  sideFrames: Record<string, number>;
  framesWithTwoSides: number;
  framesWithThreeSides: number;
  midTurn: number;
  motion: number;
  posed: number;
  stickerReadings: number;
  meanConfidence: number | null;
  firstMs: number | null;
  lastMs: number | null;
  lastCubeFoundMs: number | null;
  samples: ObservationSample[];
}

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

export interface ReconstructionDiagnostics {
  observations?: ObservationDiagnostics;
  decodeAttempts: DecodeAttemptDiagnostics[];
  error?: string;
}

export interface ReconstructionJournalEntry {
  at: number;
  version: string;
  stage: ReconstructionStage;
  solveId: string;
  modelName?: string;
  fraction?: number;
  source?: 'network' | 'cache';
  attempt?: number;
  backend?: 'webgpu' | 'wasm' | 'cloud';
  webgpuError?: string;
  moves?: number;
  reason?: string;
  durationMs?: number;
  readMs?: number;
  decodeMs?: number;
  diagnostics?: ReconstructionDiagnostics;
}

const KEY = 'cptimer:vision:last-run';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function writeVisionJournal(entry: Omit<ReconstructionJournalEntry, 'at' | 'version'>): void {
  try {
    const record: ReconstructionJournalEntry = { ...entry, at: Date.now(), version: APP_VERSION };
    localStorage.setItem(KEY, JSON.stringify(record));
  } catch { /* Safari private mode or quota: diagnostics are best-effort. */ }
}

/** Compact, serialisable summary of what the camera saw (no pixel data, no raw frames). */
export function summarizeObservations(observations: readonly FrameObservation[]): ObservationDiagnostics {
  const sideFrames = Object.fromEntries(SIDE_ORDER.map((side) => [side, 0]));
  const found: number[] = [];
  let stickers = 0;
  let confidence = 0;
  let confidenceCount = 0;
  let withStickers = 0;
  let twoSides = 0;
  let threeSides = 0;
  let midTurn = 0;
  let motion = 0;
  let posed = 0;
  for (let i = 0; i < observations.length; i++) {
    const o = observations[i]!;
    if (o.midTurn) midTurn++;
    if (o.motion?.length) motion++;
    if (Array.isArray((o as FrameObservation & { poseRvec?: unknown }).poseRvec)) posed++;
    if (!o.cubeFound) continue;
    found.push(i);
    if (o.sides.length >= 2) twoSides++;
    if (o.sides.length >= 3) threeSides++;
    let hasSticker = false;
    for (const side of o.sides) {
      if (side.side in sideFrames) sideFrames[side.side] = (sideFrames[side.side] ?? 0) + 1;
      for (const sticker of side.stickers) {
        if (!sticker.color) continue;
        hasSticker = true;
        stickers++;
        confidence += sticker.confidence;
        confidenceCount++;
      }
    }
    if (hasSticker) withStickers++;
  }
  const sampled: number[] = [];
  if (found.length) {
    const add = (index: number) => {
      if (index >= 0 && !sampled.includes(index)) sampled.push(index);
    };
    add(found[0]!);
    for (const fraction of [0.25, 0.5, 0.75]) add(found[Math.min(found.length - 1, Math.floor(found.length * fraction))]!);
    add(found[found.length - 1]!);
  }
  const samples: ObservationSample[] = sampled.sort((a, b) => a - b).map((i) => {
    const o = observations[i]!;
    return {
      tMs: Math.round(o.tMs),
      cubeFound: o.cubeFound,
      midTurn: Boolean(o.midTurn),
      sides: o.sides.map((side) => ({
        side: side.side,
        colours: side.stickers.map((s) => s.color ? (COLOUR_LETTER[s.color] ?? s.color) : '.').join(''),
        view: Number((side.view ?? 0).toFixed(2)),
      })),
    };
  });
  return {
    frames: observations.length,
    cubeFound: found.length,
    withStickers,
    sideFrames,
    framesWithTwoSides: twoSides,
    framesWithThreeSides: threeSides,
    midTurn,
    motion,
    posed,
    stickerReadings: stickers,
    meanConfidence: confidenceCount ? Number((confidence / confidenceCount).toFixed(3)) : null,
    firstMs: observations.length ? Math.round(observations[0]!.tMs) : null,
    lastMs: observations.length ? Math.round(observations[observations.length - 1]!.tMs) : null,
    lastCubeFoundMs: found.length ? Math.round(observations[found[found.length - 1]!]!.tMs) : null,
    samples,
  };
}

export function lastVisionJournal(): ReconstructionJournalEntry | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const entry = JSON.parse(raw) as ReconstructionJournalEntry;
    if (Date.now() - entry.at > MAX_AGE_MS) return null;
    return entry;
  } catch {
    return null;
  }
}

/** Download the most recent reconstruction entry (used from the solve dialog after a failure). */
export function downloadVisionJournal(): boolean {
  const entry = lastVisionJournal();
  if (!entry) return false;
  const blob = new Blob([JSON.stringify(entry, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: `cptimer-reconstruction-${entry.solveId.slice(0, 8)}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
