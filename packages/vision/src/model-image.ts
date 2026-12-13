export interface RgbaImage { width: number; height: number; data: ArrayLike<number> }
export interface ModelLetterbox { pixels: Uint8ClampedArray; transform: { scale: number; x: number; y: number; width: number; height: number } }
export interface PaddedModelCrop extends ModelLetterbox { origin: [number, number]; crop: [number, number, number, number] }

function roundEven(value: number): number {
  const lower = Math.floor(value), fraction = value - lower;
  return fraction < .5 ? lower : fraction > .5 ? lower + 1 : lower % 2 === 0 ? lower : lower + 1;
}

function validate(image: RgbaImage, edge: number): void {
  if (!Number.isSafeInteger(image.width) || !Number.isSafeInteger(image.height) || image.width < 1 || image.height < 1 ||
      !Number.isSafeInteger(edge) || edge < 1 || image.data.length !== image.width * image.height * 4) {
    throw new Error('Invalid RGBA model image');
  }
}

function resizeCrop(image: RgbaImage, left: number, top: number, width: number, height: number, targetWidth: number, targetHeight: number, area: boolean): Uint8ClampedArray {
  const output = new Uint8ClampedArray(targetWidth * targetHeight * 4);

  for (let dy = 0; dy < targetHeight; dy++) {
    for (let dx = 0; dx < targetWidth; dx++) {
      const out = 4 * (dy * targetWidth + dx);
      if (area) {
        const sx0 = dx * width / targetWidth, sx1 = (dx + 1) * width / targetWidth;
        const sy0 = dy * height / targetHeight, sy1 = (dy + 1) * height / targetHeight;
        const totalArea = (sx1 - sx0) * (sy1 - sy0);
        const sums = [0, 0, 0];
        for (let sy = Math.floor(sy0); sy < Math.ceil(sy1); sy++) {
          const oy = Math.min(sy1, sy + 1) - Math.max(sy0, sy);
          for (let sx = Math.floor(sx0); sx < Math.ceil(sx1); sx++) {
            const weight = oy * (Math.min(sx1, sx + 1) - Math.max(sx0, sx));
            const offset = 4 * ((top + sy) * image.width + left + sx);
            for (let c = 0; c < 3; c++) sums[c]! += image.data[offset + c]! * weight;
          }
        }
        for (let c = 0; c < 3; c++) output[out + c] = sums[c]! / totalArea;
      } else {
        const sx = Math.max(0, (dx + .5) * width / targetWidth - .5);
        const sy = Math.max(0, (dy + .5) * height / targetHeight - .5);
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const x1 = Math.min(x0 + 1, width - 1), y1 = Math.min(y0 + 1, height - 1);
        const fx = sx - x0, fy = sy - y0;
        const a = 4 * ((top + y0) * image.width + left + x0);
        const b = 4 * ((top + y0) * image.width + left + x1);
        const c = 4 * ((top + y1) * image.width + left + x0);
        const d = 4 * ((top + y1) * image.width + left + x1);
        for (let channel = 0; channel < 3; channel++) {
          const upper = image.data[a + channel]! * (1 - fx) + image.data[b + channel]! * fx;
          const lower = image.data[c + channel]! * (1 - fx) + image.data[d + channel]! * fx;
          output[out + channel] = upper * (1 - fy) + lower * fy;
        }
      }
      output[out + 3] = 255;
    }
  }
  return output;
}

function render(image: RgbaImage, left: number, top: number, width: number, height: number, edge: number): ModelLetterbox {
  const scale = Math.min(edge / height, edge / width);
  const resizedWidth = Math.max(1, roundEven(width * scale));
  const resizedHeight = Math.max(1, roundEven(height * scale));
  const x = Math.floor((edge - resizedWidth) / 2), y = Math.floor((edge - resizedHeight) / 2);
  const pixels = new Uint8ClampedArray(edge * edge * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = pixels[i + 1] = pixels[i + 2] = 114;
    pixels[i + 3] = 255;
  }
  const resized = resizeCrop(image, left, top, width, height, resizedWidth, resizedHeight, scale < 1);
  for (let row = 0; row < resizedHeight; row++) {
    pixels.set(resized.subarray(4 * row * resizedWidth, 4 * (row + 1) * resizedWidth), 4 * ((y + row) * edge + x));
  }
  return { pixels, transform: { scale, x, y, width, height } };
}

/** OpenCV-compatible square letterbox: INTER_AREA down, INTER_LINEAR up, 114 padding. */
export function letterboxRgba(image: RgbaImage, edge: number): ModelLetterbox {
  validate(image, edge);
  return render(image, 0, 0, image.width, image.height, edge);
}

/** Apply model_frames.py padded_crop's 26% expansion and letterbox the crop. */
export function paddedCropLetterboxRgba(image: RgbaImage, box: readonly [number, number, number, number], edge: number): PaddedModelCrop {
  validate(image, edge);
  const [x0, y0, x1, y1] = box;
  if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) throw new Error('Invalid model crop box');
  const dx = roundEven((x1 - x0) * .26), dy = roundEven((y1 - y0) * .26);
  const left = Math.max(0, x0 - dx), top = Math.max(0, y0 - dy);
  const right = Math.min(image.width, x1 + dx), bottom = Math.min(image.height, y1 + dy);
  if (right <= left || bottom <= top) throw new Error('Model crop is outside the image');
  const width = right - left, height = bottom - top;
  return { ...render(image, left, top, width, height, edge), origin: [left, top], crop: [left, top, right, bottom] };
}
