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

interface ResampleSpan { start: number; weights: number[]; area: number }

function areaSpans(sourceLength: number, targetLength: number): ResampleSpan[] {
  return Array.from({ length: targetLength }, (_, target) => {
    const start = target * sourceLength / targetLength;
    const end = (target + 1) * sourceLength / targetLength;
    const first = Math.floor(start), last = Math.ceil(end);
    const weights = Array.from({ length: last - first }, (_, i) =>
      Math.max(0, Math.min(end, first + i + 1) - Math.max(start, first + i)));
    return { start: first, weights, area: end - start };
  });
}

function resizeCrop(image: RgbaImage, left: number, top: number, width: number, height: number, targetWidth: number, targetHeight: number, area: boolean): Uint8ClampedArray {
  const output = new Uint8ClampedArray(targetWidth * targetHeight * 4);
  const data = image.data;
  if (area) {
    const xs = areaSpans(width, targetWidth), ys = areaSpans(height, targetHeight);
    for (let dy = 0; dy < targetHeight; dy++) {
      const ySpan = ys[dy]!;
      for (let dx = 0; dx < targetWidth; dx++) {
        const xSpan = xs[dx]!;
        let r = 0, g = 0, b = 0;
        for (let sy = 0; sy < ySpan.weights.length; sy++) {
          const row = 4 * ((top + ySpan.start + sy) * image.width + left + xSpan.start);
          const wy = ySpan.weights[sy]!;
          for (let sx = 0; sx < xSpan.weights.length; sx++) {
            const weight = wy * xSpan.weights[sx]!;
            const offset = row + 4 * sx;
            r += data[offset]! * weight;
            g += data[offset + 1]! * weight;
            b += data[offset + 2]! * weight;
          }
        }
        const out = 4 * (dy * targetWidth + dx);
        const totalArea = ySpan.area * xSpan.area;
        output[out] = r / totalArea;
        output[out + 1] = g / totalArea;
        output[out + 2] = b / totalArea;
        output[out + 3] = 255;
      }
    }
    return output;
  }

  const xa = new Int32Array(targetWidth), xb = new Int32Array(targetWidth), xf = new Float64Array(targetWidth);
  const ya = new Int32Array(targetHeight), yb = new Int32Array(targetHeight), yf = new Float64Array(targetHeight);
  for (let dx = 0; dx < targetWidth; dx++) {
    const sx = Math.max(0, (dx + .5) * width / targetWidth - .5);
    const x0 = Math.floor(sx);
    xa[dx] = x0;
    xb[dx] = Math.min(x0 + 1, width - 1);
    xf[dx] = sx - x0;
  }
  for (let dy = 0; dy < targetHeight; dy++) {
    const sy = Math.max(0, (dy + .5) * height / targetHeight - .5);
    const y0 = Math.floor(sy);
    ya[dy] = top + y0;
    yb[dy] = top + Math.min(y0 + 1, height - 1);
    yf[dy] = sy - y0;
  }
  for (let dy = 0; dy < targetHeight; dy++) {
    const rowA = ya[dy]! * image.width + left, rowC = yb[dy]! * image.width + left;
    const fy = yf[dy]!, invFy = 1 - fy;
    for (let dx = 0; dx < targetWidth; dx++) {
      const fx = xf[dx]!, invFx = 1 - fx;
      const a = 4 * (rowA + xa[dx]!), b = 4 * (rowA + xb[dx]!);
      const c = 4 * (rowC + xa[dx]!), d = 4 * (rowC + xb[dx]!);
      const out = 4 * (dy * targetWidth + dx);
      for (let channel = 0; channel < 3; channel++) {
        const upper = data[a + channel]! * invFx + data[b + channel]! * fx;
        const lower = data[c + channel]! * invFx + data[d + channel]! * fx;
        output[out + channel] = upper * invFy + lower * fy;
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

/** Geometry of the 26%-expanded padded crop, without resampling pixels. */
export function paddedCropGeometry(image: RgbaImage, box: readonly [number, number, number, number], edge: number): { origin: [number, number]; crop: [number, number, number, number]; transform: ModelLetterbox['transform'] } {
  validate(image, edge);
  const [x0, y0, x1, y1] = box;
  if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) throw new Error('Invalid model crop box');
  const dx = roundEven((x1 - x0) * .26), dy = roundEven((y1 - y0) * .26);
  const left = Math.max(0, x0 - dx), top = Math.max(0, y0 - dy);
  const right = Math.min(image.width, x1 + dx), bottom = Math.min(image.height, y1 + dy);
  if (right <= left || bottom <= top) throw new Error('Model crop is outside the image');
  const width = right - left, height = bottom - top;
  const scale = Math.min(edge / height, edge / width);
  const resizedWidth = Math.max(1, roundEven(width * scale));
  const resizedHeight = Math.max(1, roundEven(height * scale));
  return { origin: [left, top], crop: [left, top, right, bottom],
    transform: { scale, x: Math.floor((edge - resizedWidth) / 2), y: Math.floor((edge - resizedHeight) / 2), width, height } };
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
