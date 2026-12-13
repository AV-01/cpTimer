import { expect, it } from 'vitest';
import { frameCube, nextFollowBox, overlayCube } from '../src/camera/framing.js';
import { isConfigurable, optionsFor } from '../src/layout/panel-options.js';

it('holds pan and zoom through detection loss and resumes on a fresh box', () => {
  const first = { x: .67, y: .4, w: .1, h: .1, seenAt: 100 };
  const current = nextFollowBox(undefined, first, 150);
  expect(current).toBe(first);
  expect(nextFollowBox(current, undefined, 900)).toBe(first);
  expect(nextFollowBox(current, first, 30_000)).toBe(first);
  expect(nextFollowBox(current, { ...first, w: 0, seenAt: 30_000 }, 30_010)).toBe(first);
  const next = { ...first, x: .2, seenAt: 30_020 };
  expect(nextFollowBox(current, next, 30_050)).toBe(next);
});

it('leaves a new preview untracked until it has a fresh detection', () => {
  expect(nextFollowBox(undefined, { x: .2, y: .3, w: .2, h: .2, seenAt: 50 }, 2000)).toBeUndefined();
});
it('offers opt-in follow via the Camera panel configuration', () => {
  expect(isConfigurable('camera')).toBe(true);
  expect(optionsFor('camera', undefined).followCube).toBe(false);
  expect(optionsFor('camera', { camera: {followCube: true} }).followCube).toBe(true);
});

it('zooms and centres an off-centre cube in a mirrored preview', () => {
  const view = frameCube({x:.67,y:.4,w:.10,h:.10}, 1600, 900, 800, 450);
  expect(view.zoom).toBeGreaterThan(1.5);
  expect(.5 - (.72 - .5) * view.zoom + view.x / 800).toBeCloseTo(.5);
  expect(.5 + (.45 - .5) * view.zoom + view.y / 450).toBeCloseTo(.5);
});

it('keeps the detection overlay aligned with the mirrored, temporally cropped source video', () => {
  const marker = overlayCube({ x: .67, y: .4, w: .1, h: .1 }, 1600, 900, 800, 450)!;
  expect(marker.left + marker.width / 2).toBeCloseTo(400);
  expect(marker.top + marker.height / 2).toBeCloseTo(225);
  expect(overlayCube(undefined, 1600, 900, 800, 450)).toBeNull();
});

it('falls back to the full frame without a valid box and clamps near the edge', () => {
  expect(frameCube(undefined, 1600, 900, 300, 240)).toEqual({zoom:1,x:0,y:0});
  expect(frameCube({x:NaN,y:0,w:.5,h:.3}, 1600, 900, 300, 240).zoom).toBe(1);
  const edge = frameCube({x:.94,y:.9,w:.05,h:.05}, 1600, 900, 800, 450);
  expect(edge.x).toBeCloseTo((edge.zoom - 1) * 400);
  expect(edge.y).toBeCloseTo(-(edge.zoom - 1) * 225);
});
