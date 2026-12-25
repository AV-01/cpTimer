import { expect, it } from 'vitest';
import { SOLVED_FACELETS, WCA_SCHEME, type Face, type FrameObservation, type ViewSide } from '@cube/contracts';
import { applyMoves, invertAlg, parseAlg, formatAlg } from '@cube/engine';
import { CubeCore, reconstruct, summarizeSolve } from '../../../native/ios/core.js';
import cfop from '../../engine/test/fixtures/cfop-solves.json';

const sides: ViewSide[] = ['up', 'right', 'front'];
const reading = (tMs: number, state: string): FrameObservation => ({ frame: tMs / 100, tMs, cubeFound: true,
  sides: sides.map((side, j) => ({ side, stickers: [...state.slice(j * 9, j * 9 + 9)].map(c => ({
    color: WCA_SCHEME[c as Face], confidence: .98,
  })) })) });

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
  expect(reconstruct([reading(0, scrambled), reading(100, scrambled), reading(200, scrambled), reading(300, scrambled)], options)).toBeNull();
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
