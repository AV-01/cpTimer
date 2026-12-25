type Box = readonly [number, number, number, number];

export interface TargetCandidate {
  box: Box;
  score: number;
}

interface AxisWeight {
  start: number;
  weights: number[];
  area: number;
}

const TARGET_WIDTH = 160;
const TARGET_HEIGHT = 90;
const HISTORY_LENGTH = 4;

function roundEven(value: number): number {
  const lower = Math.floor(value), fraction = value - lower;
  return fraction < .5 ? lower : fraction > .5 ? lower + 1 : lower % 2 === 0 ? lower : lower + 1;
}

const areaWeightsCache = new Map<string, AxisWeight[]>();

function areaWeights(sourceLength: number, targetLength: number): AxisWeight[] {
  const key = `${sourceLength}/${targetLength}`;
  const cached = areaWeightsCache.get(key);
  if (cached) return cached;
  const result = Array.from({ length: targetLength }, (_, target) => {
    const start = target * sourceLength / targetLength;
    const end = (target + 1) * sourceLength / targetLength;
    const first = Math.floor(start), last = Math.ceil(end);
    const weights = Array.from({ length: last - first }, (_, i) =>
      Math.max(0, Math.min(end, first + i + 1) - Math.max(start, first + i)));
    return { start: first, weights, area: end - start };
  });
  if (areaWeightsCache.size >= 32) areaWeightsCache.delete(areaWeightsCache.keys().next().value!);
  areaWeightsCache.set(key, result);
  return result;
}

function resizeAreaRgb(image: ArrayLike<number>, width: number, height: number): Uint8Array {
  const horizontal = areaWeights(width, TARGET_WIDTH);
  const vertical = areaWeights(height, TARGET_HEIGHT);
  const output = new Uint8Array(TARGET_WIDTH * TARGET_HEIGHT * 3);
  for (let y = 0; y < TARGET_HEIGHT; y++) {
    const yw = vertical[y]!;
    for (let x = 0; x < TARGET_WIDTH; x++) {
      const xw = horizontal[x]!;
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < yw.weights.length; dy++) {
        const wy = yw.weights[dy]!;
        const row = 4 * ((yw.start + dy) * width + xw.start);
        for (let dx = 0; dx < xw.weights.length; dx++) {
          const weight = wy * xw.weights[dx]!;
          const pixel = row + 4 * dx;
          r += image[pixel]! * weight;
          g += image[pixel + 1]! * weight;
          b += image[pixel + 2]! * weight;
        }
      }
      const out = 3 * (y * TARGET_WIDTH + x), area = yw.area * xw.area;
      output[out] = roundEven(r / area);
      output[out + 1] = roundEven(g / area);
      output[out + 2] = roundEven(b / area);
    }
  }
  return output;
}

function centerDistance(a: Box, b: Box): number {
  return Math.hypot((a[0] + a[2] - b[0] - b[2]) / 2, (a[1] + a[3] - b[1] - b[3]) / 2);
}

function activity(diff: Uint8Array, box: Box, width: number, height: number, floor: number): number {
  const [x0, y0, x1, y1] = box;
  const insetX = (x1 - x0) * .14, insetY = (y1 - y0) * .14;
  const left = Math.max(0, Math.min(TARGET_WIDTH, roundEven((x0 + insetX) * TARGET_WIDTH / width)));
  const right = Math.max(0, Math.min(TARGET_WIDTH, roundEven((x1 - insetX) * TARGET_WIDTH / width)));
  const top = Math.max(0, Math.min(TARGET_HEIGHT, roundEven((y0 + insetY) * TARGET_HEIGHT / height)));
  const bottom = Math.max(0, Math.min(TARGET_HEIGHT, roundEven((y1 - insetY) * TARGET_HEIGHT / height)));
  const count = (right - left) * (bottom - top);
  if (count <= 0) return 0;
  let sum = 0;
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    sum += Math.min(Math.max(0, diff[y * TARGET_WIDTH + x]! - floor - 4), 35);
  }
  return sum / count / 35;
}

/** Port of the standalone reader's moving-target selection and four-frame history. */
export class MovingTarget {
  private history: Uint8Array[] = [];
  private active: Box | null = null;
  private misses = 0;

  reset(): void {
    this.history = [];
    this.active = null;
    this.misses = 0;
  }

  choose(
    rgba: ArrayLike<number>,
    width: number,
    height: number,
    candidates: readonly TargetCandidate[],
  ): [number, number, number, number] | null {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || rgba.length !== width * height * 4) {
      throw new Error('Invalid target-tracker image');
    }
    const older = this.history[0];
    this.history = [...this.history, resizeAreaRgb(rgba, width, height)].slice(-HISTORY_LENGTH);
    const eligible = candidates.filter((candidate) => candidate.score >= .42);
    if (!older) return eligible.length === 1 ? [...eligible[0]!.box] : null;

    const current = this.history.at(-1)!;
    const diff = new Uint8Array(TARGET_WIDTH * TARGET_HEIGHT);
    for (let i = 0; i < diff.length; i++) {
      const offset = 3 * i;
      diff[i] = Math.max(
        Math.abs(current[offset]! - older[offset]!),
        Math.abs(current[offset + 1]! - older[offset + 1]!),
        Math.abs(current[offset + 2]! - older[offset + 2]!),
      );
    }
    const sorted = Array.from(diff).sort((a, b) => a - b);
    const middle = sorted.length >>> 1;
    const floor = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
    if (floor > 28) {
      this.active = null;
      this.misses = 0;
      return null;
    }

    const ranked = eligible.map((candidate, index) => {
      const box = candidate.box;
      const near = this.active !== null && centerDistance(box, this.active) < 1.4 * Math.max(
        this.active[2] - this.active[0], this.active[3] - this.active[1], box[2] - box[0], box[3] - box[1],
      );
      const move = activity(diff, box, width, height, floor);
      return { candidate, index, near, move, value: move + .16 * candidate.score + (near ? .23 : 0) };
    }).sort((a, b) => b.value - a.value || a.index - b.index);

    for (const item of ranked) {
      const { candidate, near, move } = item;
      const enough = move > .16 || (near && this.misses < 10) ||
        (this.active === null && ranked.length === 1 && candidate.score > .67);
      if (!enough || (this.active !== null && !near && this.misses < 5)) continue;
      if (move > .16 || (this.active !== null && near)) {
        this.active = candidate.box;
        this.misses = 0;
      }
      return [...candidate.box];
    }
    this.misses++;
    return null;
  }
}
