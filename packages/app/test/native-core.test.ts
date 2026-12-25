import { expect, it } from 'vitest';
import { SOLVED_FACELETS, WCA_SCHEME, type Face, type FrameObservation, type ViewSide } from '@cube/contracts';
import { applyMoves, invertAlg, parseAlg, formatAlg } from '@cube/engine';
import { CubeCore, GUIDED_EDGE, guidedFrameChanged, reconstruct, reconstructionDiagnostics, summarizeSolve } from '../../../native/ios/core.js';
import cfop from '../../engine/test/fixtures/cfop-solves.json';

const sides: ViewSide[] = ['up', 'right', 'front'];
const reading = (tMs: number, state: string): FrameObservation => ({ frame: tMs / 100, tMs, cubeFound: true,
  sides: sides.map((side, j) => ({ side, stickers: [...state.slice(j * 9, j * 9 + 9)].map(c => ({
    color: WCA_SCHEME[c as Face], confidence: .98,
  })) })) });

it('keeps neural refresh for color movement even when brightness cancels', () => {
  const reference = new Uint8ClampedArray(GUIDED_EDGE * GUIDED_EDGE * 4).fill(100);
  const current = reference.slice();
  expect(guidedFrameChanged(current, reference)).toBe(false);
  const pixel = 4 * (GUIDED_EDGE + 1);
  current[pixel] = 130;
  current[pixel + 1] = 70;
  expect(guidedFrameChanged(current, reference)).toBe(true);
  current.set(reference);
  for (let p = 0; p < current.length; p += 4) {
    current[p] = current[p + 1] = current[p + 2] = 101;
  }
  expect(guidedFrameChanged(current, reference)).toBe(true);
});

it('uses a legal 25-turn practice scramble without a worker or network', () => {
  const moves = parseAlg(CubeCore.scramble());
  expect(moves).toHaveLength(25);
  expect(moves.every(({ family }, i) => 'UDLRFB'.includes(family) && family !== moves[i - 1]?.family)).toBe(true);
});

it('reports the observed solve and rejects absent or inconsistent evidence', () => {
  const options = { scramble: 'R', stopMs: 300, preset: 'fast' as const, orientation: { top: 'U', front: 'F' } };
  const scrambled = applyMoves(SOLVED_FACELETS, parseAlg('R'));
  expect(reconstruct([reading(0, scrambled), reading(100, scrambled), reading(200, SOLVED_FACELETS),
    reading(300, SOLVED_FACELETS)], options)?.moves).toEqual([
    { move: "z'", startMs: -1, endMs: -1 }, { move: "U'", startMs: 120, endMs: 200 },
  ]);
  expect(reconstruct([], options)).toBeNull();
  expect(reconstruct([reading(0, SOLVED_FACELETS), reading(100, SOLVED_FACELETS),
    reading(200, SOLVED_FACELETS), reading(300, SOLVED_FACELETS)], options)).toBeNull();
  expect(reconstruct([reading(0, scrambled), reading(100, scrambled), reading(200, scrambled), reading(300, scrambled)], options)).toBeNull();
});

it('keeps a witnessed solved finish when the cube is set down before Stop', () => {
  const scrambled = applyMoves(SOLVED_FACELETS, parseAlg('R'));
  const frames = [reading(0, scrambled), reading(100, scrambled), reading(200, SOLVED_FACELETS),
    reading(300, SOLVED_FACELETS), { frame: 8, tMs: 800, cubeFound: false, sides: [] } satisfies FrameObservation];
  const result = reconstruct(frames, { scramble: 'R', stopMs: 1200, preset: 'fast',
    orientation: { top: 'U', front: 'F' } });
  expect(result?.totalMs).toBe(1200);
  expect(result?.moves.at(-1)?.endMs).toBe(200);
});

it('does not revoke a verified timed finish when the cube is moved after Stop', () => {
  const scrambled = applyMoves(SOLVED_FACELETS, parseAlg('R'));
  const result = reconstruct([reading(0, scrambled), reading(100, scrambled),
    reading(200, SOLVED_FACELETS), reading(300, SOLVED_FACELETS),
    { ...reading(900, scrambled), midTurn: true }], {
    scramble: 'R', stopMs: 500, preset: 'fast', orientation: { top: 'U', front: 'F' },
  });
  expect(result?.moves.at(-1)?.endMs).toBe(200);
});

it('uses camera-slot colors and accepts one face only when it witnesses the final turn', () => {
  const scrambled = applyMoves(SOLVED_FACELETS, parseAlg('R'));
  const options = { scramble: 'R', stopMs: 500, preset: 'fast' as const, orientation: { top: 'U', front: 'F' } };
  const oneFace = (tMs: number, side: ViewSide) => ({
    ...reading(tMs, SOLVED_FACELETS), sides: reading(tMs, SOLVED_FACELETS).sides.filter(s => s.side === side),
  });
  // R changes the visible front column, but its own right face stays uniform.
  expect(reconstruct([reading(0, scrambled), reading(100, scrambled), oneFace(200, 'front'),
    oneFace(300, 'front')], options)).not.toBeNull();
  expect(reconstruct([reading(0, scrambled), reading(100, scrambled), oneFace(200, 'right'),
    oneFace(300, 'right')], options)).toBeNull();
});

it('revokes old solved evidence after a later observed turn or contradiction', () => {
  const scrambled = applyMoves(SOLVED_FACELETS, parseAlg('R'));
  const frames = [reading(0, scrambled), reading(100, scrambled), reading(200, SOLVED_FACELETS),
    reading(300, SOLVED_FACELETS)];
  const options = { scramble: 'R', stopMs: 1000, preset: 'fast' as const, orientation: { top: 'U', front: 'F' } };
  expect(reconstruct([...frames, { ...reading(600, SOLVED_FACELETS), midTurn: true }], options)).toBeNull();
  expect(reconstruct([...frames, reading(600, scrambled)], options)).toBeNull();
  expect(reconstruct([reading(200, SOLVED_FACELETS), reading(200, SOLVED_FACELETS)], options)).toBeNull();
});

it('exports solve-relative missing-capture and finish evidence without running a search', () => {
  const report = reconstructionDiagnostics([
    { frame: 0, tMs: 40, cubeFound: false, sides: [] },
    reading(500, SOLVED_FACELETS), reading(600, SOLVED_FACELETS),
  ], 1200);
  expect(report).toMatchObject({ frames: 3, cubeFoundFrames: 2, stickerFrames: 2,
    firstMs: 40, lastMs: 600, maxGapMs: 460, stopMs: 1200,
    finish: { confirmed: true, firstMs: 500, lastMs: 600, confirmations: 2 } });
});

it('keeps named CFOP stages and measured coaching feedback from the existing engine', () => {
  const fixture = cfop.solves[0]!;
  let time = 0;
  const moves = fixture.segments.flatMap(s => {
    time += s.pauseMs ?? 500;
    return parseAlg([s.pre, s.alg].filter(Boolean).join(' ')).map(move => ({ move, tMs: time += 125, rotation: false }));
  });
  const scramble = formatAlg(invertAlg(moves.map(m => m.move)));
  const result = summarizeSolve(scramble, time, { ok: true, moves, solved: true, cameraPoses: [], finish: null,
    diagnostics: { preset: 'fast', solved: true, replaySolved: true, endStateSolved: true, decodedMoves: moves.length,
      timelineMoves: moves.length, rotations: 0, score: null, lastLayer: null, frames: 0, log: [] } });
  expect(result?.phases.map(p => p.label)).toEqual(['Cross', '1st pair', '2nd pair', '3rd pair', '4th pair', 'OLL', 'PLL', 'AUF']);
  expect(result?.phases.find(p => p.label === 'PLL')?.caseName).toBe('T');
  expect(result?.phases.map(p => p.algorithm).filter(Boolean).join(' ')).toBe(formatAlg(moves.map(m => m.move)));
  expect(result?.tips.some(t => /pause|wait|stop|recogn/i.test(`${t.title} ${t.detail}`))).toBe(true);
});
