import { expect, it } from 'vitest';
import { letterboxRgba, paddedCropGeometry, paddedCropLetterboxRgba, type RgbaImage } from '../src/model-image.js';

function image(width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number]): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(pixel(x, y), 4 * (y * width + x));
  return { width, height, data };
}

it('letterboxes with OpenCV round-to-even geometry and opaque 114 padding', () => {
  const source = image(1, 5, (_, y) => [20 + y, 40 + y, 60 + y, 0]);
  const { pixels, transform } = letterboxRgba(source, 2);
  expect(transform).toEqual({ scale: .4, x: 0, y: 0, width: 1, height: 5 });
  expect(Array.from(pixels)).toEqual([21, 41, 61, 255, 114, 114, 114, 255, 23, 43, 63, 255, 114, 114, 114, 255]);
});

it('rounds half-pixel letterbox dimensions to even before centering', () => {
  const { transform } = letterboxRgba(image(8, 5, () => [1, 2, 3, 255]), 4);
  expect(transform).toEqual({ scale: .5, x: 0, y: 1, width: 8, height: 5 });
});

it('uses INTER_AREA box averages for downscaling', () => {
  const source = image(4, 4, (x, y) => [x * 40 + y * 4, 0, 0, 255]);
  const { pixels, transform } = letterboxRgba(source, 2);
  expect(transform).toEqual({ scale: .5, x: 0, y: 0, width: 4, height: 4 });
  expect([pixels[0], pixels[4], pixels[8], pixels[12]]).toEqual([22, 102, 30, 110]);
});

it('uses INTER_LINEAR center sampling for upscaling', () => {
  const source = image(2, 2, (x, y) => [x * 100 + y * 40, 10, 30, 255]);
  const { pixels } = letterboxRgba(source, 4);
  expect([pixels[0], pixels[4], pixels[8], pixels[12], pixels[20], pixels[40], pixels[60]]).toEqual([0, 25, 75, 100, 35, 105, 140]);
});

it('matches standalone padded-crop ties-to-even expansion and clamps its origin', () => {
  const source = image(50, 50, (x, y) => [x, y, x + y, 255]);
  const { origin, crop, transform } = paddedCropLetterboxRgba(source, [0, 0, 25, 25], 4);
  expect(origin).toEqual([0, 0]);
  expect(crop).toEqual([0, 0, 31, 31]); // round(25 * .26) is 6, not JS Math.round's 7
  expect(transform).toEqual({ scale: 4 / 31, x: 0, y: 0, width: 31, height: 31 });
  expect(paddedCropLetterboxRgba(source, [25, 25, 50, 50], 4)).toMatchObject({ origin: [19, 19], crop: [19, 19, 50, 50] });
});
it('reports the same padded-crop geometry without producing pixels', () => {
  const source = image(50, 50, (x, y) => [x, y, x + y, 255]);
  const full = paddedCropLetterboxRgba(source, [25, 25, 50, 50], 4);
  expect(paddedCropGeometry(source, [25, 25, 50, 50], 4)).toEqual({ origin: full.origin, crop: full.crop, transform: full.transform });
});
