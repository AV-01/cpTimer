import { describe, expect, it } from 'vitest';
import type { FrameObservation, Move } from '@cube/contracts';
import { parseAlg } from '@cube/engine';
import * as worker from '../src/camera/decode.worker.js';
import { summarizeObservations } from '../src/camera/reconstruction-journal.js';

const replayMovesSolve = (worker as unknown as {
  replayMovesSolve?: (scramble: string, moves: readonly Move[]) => boolean;
}).replayMovesSolve;

describe('decode worker replay verification', () => {
  it('accepts only move timelines that solve the supplied scramble', () => {
    expect(replayMovesSolve).toBeTypeOf('function');
    expect(replayMovesSolve!('R U F', parseAlg("F' U' R'"))).toBe(true);
    expect(replayMovesSolve!('R U F', parseAlg("F' U'"))).toBe(false);
  });

  it('returns failure diagnostics from a decode replay that did not solve', () => {
    const reply = worker.decodeVideoRequest({ observations: [], scramble: 'R', startMs: 0, stopMs: 1000, preset: 'fast' });
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(reply.solved).toBe(false);
    expect(reply.diagnostics).toMatchObject({
      preset: 'fast',
      solved: false,
      replaySolved: false,
      endStateSolved: false,
      decodedMoves: 0,
      timelineMoves: 0,
    });
    expect(reply.diagnostics.log).toContain('no usable sticker observations');
  });
});

describe('reconstruction observation diagnostics', () => {
  it('summarises what the camera saw and samples colour grids', () => {
    const stickers = (color: 'Y' | null) => Array.from({ length: 9 }, () => ({ color, confidence: color ? 0.9 : 0 }));
    const observations: FrameObservation[] = [
      { frame: 0, tMs: 100, cubeFound: false, sides: [] },
      { frame: 1, tMs: 200, cubeFound: true, midTurn: true, sides: [
        { side: 'up', stickers: stickers('Y'), view: 0.8 },
        { side: 'front', stickers: stickers(null), view: 0.4 },
      ], motion: [{ axis: 'x', layers: ['pos'], direction: 1, angleDeg: 30, confidence: 0.8 }] },
      { frame: 2, tMs: 300, cubeFound: true, sides: [{ side: 'up', stickers: stickers('Y'), view: 0.7 }] },
    ];
    const summary = summarizeObservations(observations);
    expect(summary).toMatchObject({
      frames: 3,
      cubeFound: 2,
      withStickers: 2,
      framesWithTwoSides: 1,
      framesWithThreeSides: 0,
      midTurn: 1,
      motion: 1,
      stickerReadings: 18,
      firstMs: 100,
      lastMs: 300,
      lastCubeFoundMs: 300,
    });
    expect(summary.sideFrames.up).toBe(2);
    expect(summary.sideFrames.front).toBe(1);
    expect(summary.samples.map((s) => s.tMs)).toEqual([200, 300]);
    expect(summary.samples[0]!.sides[0]!.colours).toBe('DDDDDDDDD');
    expect(summary.samples[0]!.sides[1]!.colours).toBe('.........');
  });
});
