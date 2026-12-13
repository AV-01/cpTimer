import { expect, it } from 'vitest';
import { FACES, SOLVED_FACELETS, WCA_SCHEME, type Face, type FrameObservation, type ViewSide } from '@cube/contracts';
import { applyMoves, parseAlg } from '@cube/engine';
import { decodeFastVideo, decodeRealVideo } from '../src/index.js';

const sides: ViewSide[] = ['up', 'right', 'front'];
const scrambled = applyMoves(SOLVED_FACELETS, parseAlg('R'));
const options = { beam: 20, em: 0 };
function reading(tMs: number, facelets: string, poseRvec?: number[]): FrameObservation & {poseRvec?: number[]} {
  return { frame: tMs, tMs, cubeFound: true, poseRvec, sides: sides.map((side, j) => ({
    side, stickers: Array.from({ length: 9 }, (_, i) => ({ color: WCA_SCHEME[facelets[j * 9 + i] as Face], confidence: .98 })),
  })) };
}

it('reports failure safely for empty, windowed-out and unreadable inputs', () => {
  const unreadable = { ...reading(0, scrambled), sides: [] };
  for (const [obs, range] of [[[], {}], [[reading(0, scrambled)], { startMs: 1000 }], [[unreadable], {}]] as const) {
    const opts = { ...options, ...range, alternatives: 3 };
    const result = decodeFastVideo([...obs], 'R', opts);
    const standard = decodeRealVideo([...obs], 'R', opts);
    expect(result).toEqual({ ...standard, log: [...standard.log, 'both fast-footage passes failed to end solved'] });
    expect(result).toMatchObject({ moves: [], states: [], solved: false, alternatives: [] });
    expect(result.log).toContain('no usable sticker observations');
  }
});

it('decodes an observed turn and only enables the pose prior with suitable evidence', () => {
  const obs = [reading(0, scrambled, [0, 0, 0]), reading(100, scrambled, [0, 0, 0]),
    reading(200, SOLVED_FACELETS, [0, 0, 0]), reading(300, SOLVED_FACELETS, [0, 0, 0])];
  const guided = decodeFastVideo(obs, 'R', options);
  expect(guided).toMatchObject({ solved: true, moves: [{ move: { family: 'R', amount: -1 }, tMs: 200 }] });
  expect(guided.log.at(-1)).toBe('fast footage: pose-guided raw turns');
  const raw = decodeFastVideo(obs.map(o => ({ ...o, poseRvec: [0, NaN, 0] })), 'R', options);
  expect(raw.moves).toEqual(guided.moves);
  expect(raw.log.at(-1)).toBe('fast footage: unassisted raw turns');
  const alternateScheme = Object.fromEntries(FACES.map((f, i) => [f, WCA_SCHEME[FACES[(i + 1) % FACES.length]!]])) as typeof WCA_SCHEME;
  const custom = obs.map(o => ({...o, sides: o.sides.map(s => ({ ...s, stickers: s.stickers.map(r => ({
    ...r, color: alternateScheme[FACES.find(f => WCA_SCHEME[f] === r.color)!],
  })) })) }));
  const withoutPrior = decodeFastVideo(custom, 'R', { ...options, scheme: alternateScheme });
  expect(withoutPrior.moves).toEqual(guided.moves);
  expect(withoutPrior.log.at(-1)).toBe('fast footage: unassisted raw turns');
});
