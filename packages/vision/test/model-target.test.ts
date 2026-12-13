import { expect, it } from 'vitest';
import { MovingTarget } from '../src/model-target.js';

function rgba(width: number, height: number, value = 0): Uint8Array {
  return new Uint8Array(width * height * 4).fill(value);
}

function fillRect(image: Uint8Array, width: number, box: readonly [number, number, number, number], value: number): void {
  const [left, top, right, bottom] = box;
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const i = 4 * (y * width + x);
    image[i] = image[i + 1] = image[i + 2] = value;
    image[i + 3] = 255;
  }
}

const moving: [number, number, number, number] = [20, 20, 60, 60];
const spare: [number, number, number, number] = [100, 20, 140, 60];

it('does not select among multiple boxes before motion history exists', () => {
  const target = new MovingTarget();
  expect(target.choose(rgba(160, 90), 160, 90, [
    { box: moving, score: .80 }, { box: spare, score: .99 },
  ])).toBeNull();
});

it('selects an active moving cube over a more confident stationary spare', () => {
  const target = new MovingTarget(), still = rgba(160, 90);
  expect(target.choose(still, 160, 90, [
    { box: moving, score: .80 }, { box: spare, score: .99 },
  ])).toBeNull();

  const turning = still.slice();
  fillRect(turning, 160, moving, 200);
  expect(target.choose(turning, 160, 90, [
    { box: moving, score: .80 }, { box: spare, score: .99 },
  ])).toEqual(moving);
  expect(target.choose(turning, 160, 90, [
    { box: moving, score: .80 }, { box: spare, score: .99 },
  ])).toEqual(moving);
});

it('retains active-box continuity through a short detector gap and rejects scene cuts', () => {
  const target = new MovingTarget(), still = rgba(160, 90);
  target.choose(still, 160, 90, [{ box: moving, score: .9 }]);
  const turning = still.slice();
  fillRect(turning, 160, moving, 200);
  expect(target.choose(turning, 160, 90, [{ box: moving, score: .8 }])).toEqual(moving);
  expect(target.choose(turning, 160, 90, [])).toBeNull();
  expect(target.choose(turning, 160, 90, [{ box: moving, score: .8 }])).toEqual(moving);

  const cut = rgba(160, 90, 255);
  expect(target.choose(cut, 160, 90, [{ box: moving, score: .99 }])).toBeNull();
});
