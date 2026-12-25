import { expect, it } from 'vitest';
import { SOLVED_FACELETS, WCA_SCHEME, type Face, type FrameObservation, type ViewSide } from '@cube/contracts';
import { applyMoves, invertAlg, parseAlg, formatAlg } from '@cube/engine';
import { CubeCore, reconstruct, reconstructionDiagnostics, summarizeSolve } from '../../../native/ios/core.js';
import cfop from '../../engine/test/fixtures/cfop-solves.json';

const sides: ViewSide[] = ['up', 'right', 'front'];
const reading = (tMs: number, state: string): FrameObservation => ({ frame: tMs / 100, tMs, cubeFound: true,
  sides: sides.map((side, j) => ({ side, stickers: [...state.slice(j * 9, j * 9 + 9)].map(c => ({
    color: WCA_SCHEME[c as Face], confidence: .98,
  })) })) });

it('accepts current flow features, validates their boundaries and repairs attempted coverage', () => {
  CubeCore.reset();
  expect(JSON.parse(CubeCore.missingRanges(1000))).toEqual([[0, 1000]]);
  const point = { x: 191.9, y: 0, confidence: .9, color: 'R' as const };
  CubeCore.observeFlow([point, { x: 10, y: 10, confidence: .8, kind: 0 }], 0, 0);
  CubeCore.observeFlow([], 1, 200);
  CubeCore.observeFlow([], 2, 800);
  expect(JSON.parse(CubeCore.missingRanges(1000))).toEqual([[201, 799]]);
  expect(CubeCore.liveCoverage(1000)).toBe(false);
  CubeCore.beginRepair();
  CubeCore.observeFlow([], 3, 400);
  CubeCore.observeFlow([], 4, 600);
  CubeCore.observeFlow([], 5, 600);
  CubeCore.endRepair();
  expect(CubeCore.liveCoverage(1000)).toBe(true);
  expect(JSON.parse(CubeCore.observationSnapshot()).map((o: FrameObservation) => o.tMs)).toEqual([0, 200, 400, 600, 800]);
  expect(() => CubeCore.observeFlow([{ ...point, x: 192 }], 6, 900)).toThrow();
  expect(() => CubeCore.observeFlow([{ ...point, y: -1 }], 6, 900)).toThrow();
  expect(() => CubeCore.observeFlow([{ ...point, color: 'X' as 'R' }], 6, 900)).toThrow();
  expect(() => CubeCore.observeFlow([{ x: 1, y: 1, confidence: .5, kind: 3 as 0 }], 6, 900)).toThrow();
});

it('decodes neural model output as features without transferring image pixels', () => {
  CubeCore.reset();
  const values = new Float32Array(16);
  values.set([96, 96, 20, 20, 0, 0, 0, .9, 0, 0, 0, 0, 0, 95, 94, .9]);
  const raw = btoa(String.fromCharCode(...new Uint8Array(values.buffer)));
  expect(JSON.parse(CubeCore.observeNeural(raw, [1, 16, 1], 0, 0)))
    .toEqual([expect.objectContaining({ x: 95, y: 94, color: 'W' })]);
  expect(CubeCore.count()).toBe(1);
});

it('counts a failed flow fit and same-frame neural recovery only once', () => {
  CubeCore.reset();
  expect(CubeCore.observeFlow([], 0, 100)).toBe(false);
  const output = btoa(String.fromCharCode(...new Uint8Array(new Float32Array(16).buffer)));
  CubeCore.observeNeural(output, [1, 16, 1], 0, 100);
  expect(CubeCore.count()).toBe(1);
  expect(JSON.parse(CubeCore.diagnostics(200)).finish.confirmations).toBe(0);
});

it('uses a legal 25-turn practice scramble without a worker or network', () => {
  const moves = parseAlg(CubeCore.scramble());
  expect(moves).toHaveLength(25);
  expect(moves.every(({ family }, i) => 'UDLRFB'.includes(family) && family !== moves[i - 1]?.family)).toBe(true);
  expect(CubeCore.preview("R U2")).toBe(applyMoves(SOLVED_FACELETS, parseAlg("R U2")));
});

it('reports the observed solve and rejects absent or inconsistent evidence', () => {
  const options = { scramble: 'R', stopMs: 300, preset: 'fast' as const, orientation: { top: 'U', front: 'F' } };
  const scrambled = applyMoves(SOLVED_FACELETS, parseAlg('R'));
  const result = reconstruct([reading(0, scrambled), reading(100, scrambled), reading(200, SOLVED_FACELETS),
    reading(300, SOLVED_FACELETS)], options);
  expect(result?.moves).toEqual([
    { move: "z'", startMs: -1, endMs: -1 }, { move: "U'", startMs: 120, endMs: 200 },
  ]);
  expect(result?.states).toEqual([
    scrambled,
    applyMoves(scrambled, parseAlg("z'")),
    applyMoves(scrambled, parseAlg("z' U'")),
  ]);
  expect(result?.states.at(-1)?.match(/(.)\1{8}/g)).toHaveLength(6);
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
  expect(result?.states).toHaveLength(moves.length + 1);
  expect(result?.states[0]).toBe(applyMoves(SOLVED_FACELETS, parseAlg(scramble)));
  for (let i = 0; i < moves.length; i++) {
    expect(result?.states[i + 1]).toBe(applyMoves(result!.states[i]!, [moves[i]!.move]));
  }
  expect(result?.states.at(-1)).toBe(SOLVED_FACELETS);
  expect(result?.phases.map(p => p.label)).toEqual(['Cross', '1st pair', '2nd pair', '3rd pair', '4th pair', 'OLL', 'PLL', 'AUF']);
  expect(result?.phases.find(p => p.label === 'PLL')?.caseName).toBe('T');
  expect(result?.phases.map(p => p.algorithm).filter(Boolean).join(' ')).toBe(formatAlg(moves.map(m => m.move)));
  expect(result?.tips.some(t => /pause|wait|stop|recogn/i.test(`${t.title} ${t.detail}`))).toBe(true);
});
