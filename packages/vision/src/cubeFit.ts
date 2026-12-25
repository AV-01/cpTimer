/**
 * Cube pose by model fitting, no learning: a virtual 3 x 3 x 3 cube is posed (orientation, position, size)
 * so that the dark lines between its pieces fall on dark lines in the image.
 *
 * Model: cube coordinates in cubie units, centred on the origin, half-size 1.5. On every face, the lines
 * between pieces (and the face's outer edges) are u, v = -1.5, -0.5, 0.5, 1.5. Camera coordinates: x right,
 * y up, z towards the camera (camera at the origin looking down -z, as in sim/render.ts); a pinhole with
 * focal length f pixels and the principal point at the image centre.
 *
 * Score (`lineScore`): at points along every predicted line on the camera-facing faces, whether the image
 * has a line there: darker than both sides (the black plastic between pieces) or a colour change across it
 * (neighbouring stickers, which is what a stickerless cube shows); along the cube's outline, a change from
 * inside to outside. Each sample is clipped, so fingers over the cube, glare and blur cost a little rather
 * than dominating.
 *
 * Start (`poseFromQuad`): four corners of one face (e.g. from the face detector) fix the pose up to the
 * two-fold tilt ambiguity of a flat square; both are fitted.
 * Search (`fitCube`): coordinate descent over rotation (3), image position (2), size (1) and focal length
 * (1), from several starts, coarse (wide side offsets) then fine, with shrinking steps.
 *
 * Turning layers (`CubePose.turn`, `fitTurn`): mid-turn the cube is two or three rigid blocks, the turning
 * slab rotated about its axis and the rest; each block draws its own lines (its outline included), so the
 * pose stays on the body and the slab's angle is measured directly. Searched over every slab.
 */
import { axisRotation, mulMat, mulVec, type Mat3, type Vec3 } from './sim/math.js';

export interface CubePose {
  /** Cube -> camera rotation (row-major). */
  R: Mat3;
  /** Cube centre in camera coordinates (z < 0). */
  t: Vec3;
  /** Focal length, pixels. */
  f: number;
  /** Optical centre in this image or crop (default: image midpoint). */
  principal?: Pt;
  /** A layer turn in progress: the cubies with lo < coordinate[axis] < hi (cube coordinates, so lo/hi are
   *  -1.5, -0.5, 0.5 or 1.5) are rotated by `angle` radians about the cube's +axis (right-handed). */
  turn?: SlabTurn;
}

export interface SlabTurn { axis: 0 | 1 | 2; lo: number; hi: number; angle: number }

/** Every slab a turn can move: 9 single layers and 6 two-layer (wide) blocks. */
export const SLABS: Omit<SlabTurn, 'angle'>[] = ([0, 1, 2] as const).flatMap((axis) =>
  [[-1.5, -0.5], [-0.5, 0.5], [0.5, 1.5], [-1.5, 0.5], [-0.5, 1.5]].map(([lo, hi]) => ({ axis, lo: lo!, hi: hi! })));

/** A rigid part of the cube: an axis-aligned box of cubies (cube coordinates) and its cube -> camera rotation. */
interface Block { lo: Vec3; hi: Vec3; pose: CubePose }

function blocks(pose: CubePose): Block[] {
  const all: Block = { lo: [-1.5, -1.5, -1.5], hi: [1.5, 1.5, 1.5], pose };
  const tn = pose.turn;
  if (!tn) return [all];
  const part = (lo: number, hi: number, rot: boolean): Block => {
    const l: Vec3 = [...all.lo], h: Vec3 = [...all.hi];
    l[tn.axis] = lo; h[tn.axis] = hi;
    return { lo: l, hi: h, pose: rot ? { ...pose, R: mulMat(pose.R, axisRotation(tn.axis, tn.angle)) } : pose };
  };
  return [part(tn.lo, tn.hi, true), ...(tn.lo > -1.5 ? [part(-1.5, tn.lo, false)] : []), ...(tn.hi < 1.5 ? [part(tn.hi, 1.5, false)] : [])];
}

/** The range of a face axis (a unit +-axis vector) over a block. */
function axisRange(ax: Vec3, b: Block): [number, number] {
  const k = ax[0] ? 0 : ax[1] ? 1 : 2, sg = ax[k]!;
  return sg > 0 ? [b.lo[k], b.hi[k]] : [-b.hi[k], -b.lo[k]];
}

/** Cube-surface faces of a block (cut faces show black plastic, no grid): normal, axes and extents. */
function blockFaces(b: Block): { n: Vec3; a: Vec3; b: Vec3; u: [number, number]; v: [number, number] }[] {
  const out = [];
  for (const n of Object.values(FACE_NORMALS)) {
    const k = n[0] ? 0 : n[1] ? 1 : 2;
    if ((n[k]! > 0 ? b.hi[k] : b.lo[k]) !== 1.5 * n[k]!) continue;
    const [a, bb] = faceAxes(n);
    out.push({ n, a, b: bb, u: axisRange(a, b), v: axisRange(bb, b) });
  }
  return out;
}

/**
 * An image as 3 channels per pixel (0..1, row-major, interleaved): luminance and two colour-opponent
 * channels (red-green, yellow-blue), so colour differences and darkness can both be measured.
 */
export interface FitImage { width: number; height: number; data: Float32Array }

export type Pt = [number, number];

export const FACE_NORMALS: Record<string, Vec3> = { R: [1, 0, 0], L: [-1, 0, 0], U: [0, 1, 0], D: [0, -1, 0], F: [0, 0, 1], B: [0, 0, -1] };
const LINES = [-1.5, -0.5, 0.5, 1.5];

/** In-face axes (a, b) for a face normal n, so a point on the face is 1.5 n + u a + v b. */
export function faceAxes(n: Vec3): [Vec3, Vec3] {
  const a: Vec3 = n[0] === 0 ? [n[2], n[0], n[1]] : [0, 0, -n[0]];
  const b: Vec3 = [n[1] * a[2] - n[2] * a[1], n[2] * a[0] - n[0] * a[2], n[0] * a[1] - n[1] * a[0]];
  return [a, b];
}

export function project(pose: CubePose, p: Vec3, w: number, h: number): Pt {
  const c = mulVec(pose.R, p);
  const z = -(c[2] + pose.t[2]);
  const [x,y]=pose.principal??[w/2,h/2];
  return [x + (pose.f * (c[0] + pose.t[0])) / z, y - (pose.f * (c[1] + pose.t[1])) / z];
}

/** How squarely a face (by its normal) faces the camera: cos of the angle to the view ray, <= 0 hidden. */
export function facing(pose: CubePose, n: Vec3): number {
  const nc = mulVec(pose.R, n);
  const centre = mulVec(pose.R, [1.5 * n[0], 1.5 * n[1], 1.5 * n[2]]);
  const ray: Vec3 = [-(centre[0] + pose.t[0]), -(centre[1] + pose.t[1]), -(centre[2] + pose.t[2])];
  const len = Math.hypot(ray[0], ray[1], ray[2]);
  return (nc[0] * ray[0] + nc[1] * ray[1] + nc[2] * ray[2]) / len;
}

/** The 4 image corners of a face, in order around it. */
export function faceQuad(pose: CubePose, n: Vec3, w: number, h: number): Pt[] {
  const [a, b] = faceAxes(n);
  return ([[-1.5, -1.5], [1.5, -1.5], [1.5, 1.5], [-1.5, 1.5]] as const).map(([u, v]) =>
    project(pose, [1.5 * n[0] + u * a[0] + v * b[0], 1.5 * n[1] + u * a[1] + v * b[1], 1.5 * n[2] + u * a[2] + v * b[2]], w, h));
}

/** Bilinear sample of the 3 channels at (x, y) into out; false outside the image. */
function sample(img: FitImage, x: number, y: number, out: Float32Array): boolean {
  const { width: w, height: h, data } = img;
  if (!(x >= 0 && y >= 0 && x <= w - 1.001 && y <= h - 1.001)) return false;
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const i = (y0 * w + x0) * 3, j = i + w * 3;
  for (let c = 0; c < 3; c++) out[c] = (data[i + c]! * (1 - fx) + data[i + 3 + c]! * fx) * (1 - fy) + (data[j + c]! * (1 - fx) + data[j + 3 + c]! * fx) * fy;
  return true;
}
const S0 = new Float32Array(3), S1 = new Float32Array(3), S2 = new Float32Array(3);
const cdist = (a: Float32Array, b: Float32Array) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

export interface ScoreOptions {
  /** Samples per cell along each line (default 3). */
  perCell?: number;
  /** Side offset as a fraction of a cubie (default 0.2; the coarse stage of fitCube uses 0.35). */
  offset?: number;
  /** Per-sample evidence is clipped to [-lo, hi] (defaults 0.05, 0.3). */
  lo?: number;
  hi?: number;
  /** Weight of the cube's outline relative to the lines between pieces (default 2). */
  outline?: number;
  /** Faces turned further than this from the camera are skipped (cos, default 0.15). */
  minFacing?: number;
  /** Weight of the flat-sticker penalty (default 1; 0 = lines only). */
  cells?: number;
}

/**
 * How well the virtual cube's lines sit on lines in the image (higher = better). At points along every
 * line on the camera-facing faces:
 * - between pieces: the larger of "the line is darker than both sides" (black plastic, stickered cubes) and
 *   "the two sides differ in colour" (neighbouring stickers, stickerless cubes);
 * - the cube's outline: the larger of "darker than the inside" and "inside and outside differ".
 * Evidence is clipped per sample, so occluding fingers cost little; outline points carry `outline` weight.
 * Summed over faces (weighted by how squarely each faces the camera), so every visible face counts. Minus a
 * penalty for colour changes inside the predicted stickers (`cells`), which rules out poses whose lines
 * cross the real grid at an angle.
 */
export function lineScore(img: FitImage, pose: CubePose, o: ScoreOptions = {}): number {
  const perCell = o.perCell ?? 3, off = o.offset ?? 0.2, lo = o.lo ?? 0.05, hi = o.hi ?? 0.3, minFacing = o.minFacing ?? 0.15, ow = o.outline ?? 2, cw = o.cells ?? 1;
  const { width: w, height: h } = img;
  let sum = 0, wsum = 0;
  for (const blk of blocks(pose)) {
    for (const { n, a, b, u: ur, v: vr } of blockFaces(blk)) {
      const fc = facing(blk.pose, n);
      if (fc < minFacing) continue;
      const P = (u: number, v: number) => project(blk.pose, [1.5 * n[0] + u * a[0] + v * b[0], 1.5 * n[1] + u * a[1] + v * b[1], 1.5 * n[2] + u * a[2] + v * b[2]], w, h);
      for (const dir of [0, 1]) {
        const [cr, sr] = dir === 0 ? [ur, vr] : [vr, ur];
        const cells = Math.round(sr[1] - sr[0]);
        for (const c of LINES) {
          if (c < cr[0] || c > cr[1]) continue;
          const outer = c === cr[0] || c === cr[1];
          const wt = fc * (outer ? ow : 1);
          for (let k = 0; k < cells * perCell; k++) {
            // Along the line, inside each of the cells it borders, away from the crossings.
            const s2 = sr[0] + Math.floor(k / perCell) + 0.2 + (0.6 * ((k % perCell) + 0.5)) / perCell;
            const [u, v] = dir === 0 ? [c, s2] : [s2, c];
            const p = P(u, v);
            // Perpendicular offsets: S1 on the + side of the line, S2 on the - side.
            const q1 = dir === 0 ? P(u + off, v) : P(u, v + off);
            const q2 = dir === 0 ? P(u - off, v) : P(u, v - off);
            const okL = sample(img, p[0], p[1], S0), ok1 = sample(img, q1[0], q1[1], S1), ok2 = sample(img, q2[0], q2[1], S2);
            if (!okL || !ok1 || !ok2) { sum -= lo * wt; wsum += wt; continue; }
            let e: number;
            if (outer) {
              const up = c > (cr[0] + cr[1]) / 2, inside = up ? S2 : S1, outside = up ? S1 : S2;
              e = Math.max(inside[0]! - S0[0]!, cdist(inside, outside));
            } else {
              e = Math.max(Math.min(S1[0]!, S2[0]!) - S0[0]!, cdist(S1, S2));
            }
            sum += Math.max(-lo, Math.min(hi, e)) * wt; wsum += wt;
          }
        }
      }
      // Flat stickers: inside each predicted sticker, colours should not change (a pose rotated or shifted off
      // the real grid puts real lines through its cells). Penalty = mean distance of 4 points from the centre's
      // colour, per cell.
      if (cw > 0) {
        for (let i = ur[0] + 0.5; i < ur[1]; i++) for (let j = vr[0] + 0.5; j < vr[1]; j++) {
          const c0 = P(i, j);
          if (!sample(img, c0[0], c0[1], S0)) continue;
          let dev = 0, m = 0;
          for (const [du, dv] of [[0.28, 0.28], [-0.28, 0.28], [0.28, -0.28], [-0.28, -0.28]] as const) {
            const q = P(i + du, j + dv);
            if (sample(img, q[0], q[1], S1)) { dev += cdist(S0, S1); m++; }
          }
          if (m) sum -= cw * fc * Math.min(hi, dev / m) * (8 * 3 * perCell) / 9;
        }
      }
    }
  }
  // A total, not a mean: a mean would rise by tilting hard-to-read side faces out of view. Scaled so one
  // face seen square-on with every line clear scores about hi.
  return wsum ? sum / (8 * 3 * perCell * (1 + (ow - 1) / 2)) : -Infinity;
}

/** Rotation from an axis-angle vector (Rodrigues). */
export function rotVec(w: Vec3): Mat3 {
  const th = Math.hypot(w[0], w[1], w[2]);
  if (th < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const [x, y, z] = [w[0] / th, w[1] / th, w[2] / th], c = Math.cos(th), s = Math.sin(th), C = 1 - c;
  return [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C];
}

/**
 * Pose moved by small steps: rotation (camera axes, radians), image shift (pixels at the cube's depth),
 * log size, log focal length (perspective strength, keeping the cube's image size).
 */
function step(p: CubePose, d: number[]): CubePose {
  const R = d[0] || d[1] || d[2] ? mulMat(rotVec([d[0]!, d[1]!, d[2]!]), p.R) : p.R;
  const z = -p.t[2];
  const t: Vec3 = [p.t[0] + (d[3]! * z) / p.f, p.t[1] - (d[4]! * z) / p.f, p.t[2]];
  // Size: move along the viewing ray, so the cube grows about its own image position. Focal: scale the
  // distance with it, so only the perspective changes.
  const kf = Math.exp(d[6] ?? 0), k = Math.exp(-d[5]!) * kf;
  const turn = p.turn && d[7] ? { ...p.turn, angle: p.turn.angle + d[7] } : p.turn;
  return { ...p, R, t: [t[0] * k, t[1] * k, t[2] * k], f: p.f * kf, ...(turn ? { turn } : {}) };
}

/** Maximise `score` by coordinate descent with shrinking steps. Steps: rad, rad, rad, px, px, log size[, log focal[, turn angle rad]]; a 0 step is skipped. */
export function descend(start: CubePose, score: (p: CubePose) => number, steps = [0.12, 0.12, 0.12, 6, 6, 0.08], minFrac = 1 / 32, maxEvals = 3000): { pose: CubePose; score: number; evals: number } {
  let pose = start, best = score(start), evals = 1, frac = 1;
  while (frac >= minFrac && evals < maxEvals) {
    let improved = false;
    for (let i = 0; i < steps.length; i++) {
      if (!steps[i]) continue;
      for (const sgn of [1, -1]) {
        const d = [0, 0, 0, 0, 0, 0, 0, 0]; d[i] = sgn * steps[i]! * frac;
        const cand = step(pose, d);
        const s = score(cand); evals++;
        if (s > best) { best = s; pose = cand; improved = true; break; }
      }
    }
    if (!improved) frac /= 2;
  }
  return { pose, score: best, evals };
}

function quadError(pose: CubePose, quad: Pt[], w: number, h: number): number {
  const m = faceQuad(pose, [0, 1, 0], w, h);
  let best = Infinity;
  for (const rev of [false, true]) {
    const q = rev ? [...quad].reverse() : quad;
    for (let s = 0; s < 4; s++) {
      let e = 0;
      for (let k = 0; k < 4; k++) { const a = m[k]!, b = q[(k + s) % 4]!; e += (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2; }
      best = Math.min(best, e);
    }
  }
  return best;
}

/**
 * Poses whose U face (any face, by symmetry) projects onto the quad: a fit of the 4 corners from several
 * starting tilts. Returns the best few distinct ones (the flat-square tilt ambiguity), best first.
 */
export function poseFromQuad(quad: Pt[], w: number, h: number, f: number): CubePose[] {
  const cx = quad.reduce((s, p) => s + p[0], 0) / 4, cy = quad.reduce((s, p) => s + p[1], 0) / 4;
  const side = (Math.hypot(quad[1]![0] - quad[0]![0], quad[1]![1] - quad[0]![1]) + Math.hypot(quad[2]![0] - quad[1]![0], quad[2]![1] - quad[1]![1]) + Math.hypot(quad[3]![0] - quad[2]![0], quad[3]![1] - quad[2]![1]) + Math.hypot(quad[0]![0] - quad[3]![0], quad[0]![1] - quad[3]![1])) / 4;
  const z = (f * 3) / Math.max(4, side);
  const tc: Vec3 = [((cx - w / 2) * z) / f, (-(cy - h / 2) * z) / f, -z];
  const out: { pose: CubePose; err: number }[] = [];
  const spin = Math.atan2(quad[1]![1] - quad[0]![1], quad[1]![0] - quad[0]![0]);
  for (const tiltAxis of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
    for (const tilt of [0.5, 1.1]) {
      // U face towards the camera (rotate +y to +z), tilted back by `tilt` towards direction tiltAxis, spun in plane.
      let R = mulMat(axisRotation(0, Math.PI / 2 - tilt), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
      R = mulMat(axisRotation(2, -spin + tiltAxis), R);
      // Place the face centre (not the cube centre) at the quad centre.
      const fcn = mulVec(R, [0, 1.5, 0]);
      const start: CubePose = { R, t: [tc[0] - fcn[0], tc[1] - fcn[1], tc[2] - fcn[2]], f };
      const r = descend(start, (p) => -quadError(p, quad, w, h), [0.3, 0.3, 0.3, side / 4, side / 4, 0.2], 1 / 256, 4000);
      out.push({ pose: r.pose, err: -r.score });
    }
  }
  out.sort((a, b) => a.err - b.err);
  const distinct: { pose: CubePose; err: number }[] = [];
  for (const o of out) {
    if (distinct.some((d) => rotDistance(d.pose.R, o.pose.R) < 0.15)) continue;
    distinct.push(o);
    if (distinct.length === 3) break;
  }
  return distinct.map((d) => d.pose);
}

/** Angle (rad) between two rotations. */
export function rotDistance(a: Mat3, b: Mat3): number {
  // trace(a^T b)
  let tr = 0;
  for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) tr += a[k * 3 + i]! * b[k * 3 + i]!;
  return Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2)));
}

export interface FitOptions extends ScoreOptions {
  /** Random candidates tried around each start (default 300), and how far (rotation, radians per axis; default 0.35). */
  samples?: number;
  spread?: number;
  /** How many of the best candidates are refined, besides the best (default 4). */
  restarts?: number;
  /** Heaviest blur, as a fraction of a cubie (default 0.35); firstLevel 1 or 2 skips the blurred levels (tracking). */
  blur?: number;
  firstLevel?: number;
  seed?: number;
  /** Also fit the focal length (default true). */
  fitFocal?: boolean;
  /** Extra starts at these multiples of each initial pose's focal length (default 0.75, 1.3). */
  focals?: number[];
}

/**
 * Fit the cube from initial poses (e.g. poseFromQuad of a detected face): around each start, many random
 * orientations, positions, sizes (and focal lengths) are scored on a blurred copy of the image; the best few
 * are refined by coordinate descent through a blur pyramid (heavy blur and wide side offsets first, then
 * the sharp image). Best line score on the sharp image wins.
 */
export function fitCube(img: FitImage, inits: CubePose[], o: FitOptions = {}): { pose: CubePose; score: number; evals: number } {
  let a = (o.seed ?? 1) >>> 0;
  const rand = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  // A blur pyramid: on heavily blurred copies lines are wide, so starts far off still feel them; each level
  // refines the previous one's result. Candidates are scored on the most blurred level.
  const px0 = (3 * inits[0]!.f) / -inits[0]!.t[2] / 3;
  const levels = [
    { img: blur(img, Math.max(1, Math.round(px0 * (o.blur ?? 0.35)))), offset: 0.45 },
    { img: blur(img, Math.max(1, Math.round(px0 * 0.15))), offset: 0.3 },
    { img, offset: o.offset ?? 0.2 },
  ].slice(o.firstLevel ?? 0).map((l) => (p: CubePose) => lineScore(l.img, p, { ...o, offset: l.offset }));
  const coarse = levels[0]!;
  const focal = o.fitFocal ?? true;
  let best = { pose: inits[0]!, score: -Infinity, evals: 0 };
  let evals = 0;
  // Each start also at other focal lengths (the lens is unknown until fitted).
  const all = focal ? inits.flatMap((p) => (o.focals ?? [0.75, 1.3]).map((k) => step(p, [0, 0, 0, 0, 0, 0, Math.log(k)])).concat([p])) : inits;
  for (const init of all) {
    const px = (3 * init.f) / -init.t[2] / 3;  // a cubie, in pixels
    const steps = [0.15, 0.15, 0.15, px * 0.4, px * 0.4, 0.1, ...(focal ? [0.25] : [])];
    // Try many orientations, positions and sizes around the start on the blurred image, then refine the
    // best few (coordinate steps alone cannot follow a narrow ridge when everything is off at once).
    const R = o.spread ?? 0.35;
    const cands: { pose: CubePose; score: number }[] = [{ pose: init, score: coarse(init) }];
    for (let k = 0; k < (o.samples ?? 300); k++) {
      const p = step(init, [(rand() - 0.5) * 2 * R, (rand() - 0.5) * 2 * R, (rand() - 0.5) * 2 * R, (rand() - 0.5) * 1.2 * px, (rand() - 0.5) * 1.2 * px, (rand() - 0.5) * 0.35, focal ? (rand() - 0.5) * 0.5 : 0]);
      cands.push({ pose: p, score: coarse(p) });
    }
    evals += cands.length;
    cands.sort((x, y) => y.score - x.score);
    for (const c of cands.slice(0, 1 + (o.restarts ?? 4))) {
      let r = { pose: c.pose, score: c.score, evals: 0 };
      levels.forEach((lv, k) => { r = descend(r.pose, lv, steps.map((x) => x / 2 ** k), 1 / 8, 1500); evals += r.evals; });
      if (r.score > best.score) best = r;
    }
  }
  return { ...best, evals };
}

export interface TurnOptions extends ScoreOptions {
  /** Starting angles tried per slab (radians, default 0, +-0.3, +-0.6). */
  angles?: number[];
  /** How many of the best slabs are refined (default 3). */
  refine?: number;
  /** Rank the slabs on the blurred copy instead of the sharp image (default false: the blur hides turns). */
  rankCoarse?: boolean;
  /** Slabs to try (default all 15). */
  slabs?: Omit<SlabTurn, 'angle'>[];
}

/**
 * The same turned cube described with the larger block as the body: a two-layer slab turned by a is the
 * other layer turned by -a with the body rotated by a. Single layers and the middle slice stay as they are.
 */
export function canonicalTurn(p: CubePose): CubePose {
  const tn = p.turn;
  if (!tn || tn.hi - tn.lo < 2) return p;
  const lo = tn.lo === -1.5 ? tn.hi : -1.5, hi = tn.lo === -1.5 ? 1.5 : tn.lo;
  return { ...p, R: mulMat(p.R, axisRotation(tn.axis, tn.angle)), turn: { axis: tn.axis, lo, hi, angle: -tn.angle } };
}

/**
 * The best layer turn on top of a fitted pose: every slab at a few angles (0 included, so a still cube is not
 * pushed to a turn the refinement cannot leave), ranked on the sharp image (rankCoarse: on a lightly blurred
 * copy), the best few refined (angle on the blurred copy, then angle and a small pose correction on the sharp
 * image). Returns the turned pose
 * (canonicalTurn: the body is the larger block, so a fit that had locked onto the turning layer is moved
 * back onto the body) and its score next to `still`, the same blocks unturned: extra blocks add outline
 * evidence by themselves, so only the difference says whether a turn is there. The angle is normalised to
 * (-pi/4, pi/4]: a quarter-turned slab looks unturned.
 */
export function fitTurn(img: FitImage, pose: CubePose, o: TurnOptions = {}): { pose: CubePose; score: number; still: number } {
  const { turn: _, ...base } = pose;
  const px = (3 * base.f) / -base.t[2] / 3;
  const soft = blur(img, Math.max(1, Math.round(px * 0.15)));
  const coarse = (p: CubePose) => lineScore(soft, p, { ...o, offset: 0.3 });
  const fine = (p: CubePose) => lineScore(img, p, o);
  const rank = o.rankCoarse ? coarse : fine;
  // Slabs are compared by their gain over the same blocks unturned: a split cube has more outline to score
  // whatever the image shows (three blocks for a middle slice), so raw scores favour some slabs.
  const unturned = (p: CubePose) => ({ ...p, turn: { ...p.turn!, angle: 0 } });
  const cands: { pose: CubePose; gain: number }[] = [];
  for (const sl of o.slabs ?? SLABS) {
    const zero = rank({ ...base, turn: { ...sl, angle: 0 } });
    let best: { pose: CubePose; gain: number } | null = null;
    for (const angle of o.angles ?? [-0.6, -0.3, 0, 0.3, 0.6]) {
      const p = { ...base, turn: { ...sl, angle } };
      const g = rank(p) - zero;
      if (!best || g > best.gain) best = { pose: p, gain: g };
    }
    cands.push(best!);
  }
  cands.sort((x, y) => y.gain - x.gain);
  let out: { pose: CubePose; gain: number } = { pose: base, gain: -Infinity };
  for (const c of cands.slice(0, Math.max(1, o.refine ?? 3))) {
    let r = descend(c.pose, coarse, [0, 0, 0, 0, 0, 0, 0, 0.15], 1 / 8, 200);
    r = descend(r.pose, fine, [0.02, 0.02, 0.02, px * 0.1, px * 0.1, 0.02, 0, 0.05], 1 / 8, 600);
    // Gain over the unturned cube in the body's own orientation (canonical form): a wide-slab hypothesis is
    // otherwise measured against a different whole cube than the single layer it is equivalent to.
    const g = r.score - fine(unturned(canonicalTurn(r.pose)));
    if (g > out.gain) out = { pose: r.pose, gain: g };
  }
  const q = Math.PI / 2;
  const c = canonicalTurn({ ...out.pose, turn: { ...out.pose.turn!, angle: out.pose.turn!.angle - q * Math.round(out.pose.turn!.angle / q) } });
  const tn = c.turn!, angle = tn.angle - q * Math.round(tn.angle / q);
  const res = { ...c, turn: { ...tn, angle: angle <= -Math.PI / 4 ? angle + q : angle } };
  return { pose: res, score: fine(res), still: fine({ ...res, turn: { ...tn, angle: 0 } }) };
}

/** Separable box blur of radius r (all 3 channels). */
export function blur(img: FitImage, r: number): FitImage {
  const { width: w, height: h, data } = img;
  const tmp = new Float32Array(data.length), out = new Float32Array(data.length);
  for (let y = 0; y < h; y++) for (let c = 0; c < 3; c++) {
    let s = 0, n = 0;
    for (let x = -r; x < w + r; x++) {
      if (x + r < w) { s += data[(y * w + x + r) * 3 + c]!; n++; }
      if (x - r - 1 >= 0) { s -= data[(y * w + x - r - 1) * 3 + c]!; n--; }
      if (x >= 0 && x < w) tmp[(y * w + x) * 3 + c] = s / n;
    }
  }
  for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    let s = 0, n = 0;
    for (let y = -r; y < h + r; y++) {
      if (y + r < h) { s += tmp[((y + r) * w + x) * 3 + c]!; n++; }
      if (y - r - 1 >= 0) { s -= tmp[((y - r - 1) * w + x) * 3 + c]!; n--; }
      if (y >= 0 && y < h) out[(y * w + x) * 3 + c] = s / n;
    }
  }
  return { width: w, height: h, data: out };
}

/** A frame (RGBA or RGB bytes) as a FitImage: luminance and two opponent colour channels, 3 x 3 box blurred. */
export function toFitImage(data: Uint8Array | Uint8ClampedArray, width: number, height: number, channels = 4): FitImage {
  const n = width * height;
  const horizontal = new Float32Array(n * 3);
  // Convert RGBA -> luminance/opponent and blur horizontally in one pass.
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let r = 0, gr = 0, b = 0, count = 0;
      const x0 = x > 0 ? x - 1 : 0, x1 = x + 1 < width ? x + 1 : width - 1;
      for (let xx = x0; xx <= x1; xx++) {
        const i = (row + xx) * channels;
        const rr = data[i]! / 255, gg = data[i + 1]! / 255, bb = data[i + 2]! / 255;
        r += 0.299 * rr + 0.587 * gg + 0.114 * bb;
        gr += (rr - gg) * 0.5;
        b += ((rr + gg) / 2 - bb) * 0.5;
        count++;
      }
      const o = (row + x) * 3;
      horizontal[o] = r / count;
      horizontal[o + 1] = gr / count;
      horizontal[o + 2] = b / count;
    }
  }
  const out = new Float32Array(n * 3);
  for (let y = 0; y < height; y++) {
    const y0 = y > 0 ? y - 1 : 0, y1 = y + 1 < height ? y + 1 : height - 1;
    const count = y1 - y0 + 1;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let yy = y0; yy <= y1; yy++) sum += horizontal[(yy * width + x) * 3 + c]!;
        out[o + c] = sum / count;
      }
    }
  }
  return { width, height, data: out };
}
