import { applyH, fitHomography, invertH, type FaceFit, type Homography } from './lattice.js';
import type { StickerPoint } from './weighted-stickers.js';

export interface GridLandmark {
  readonly x: number; readonly y: number; readonly kind: 0 | 1 | 2; readonly confidence: number;
}
const edge = (i: number) => i === 0 || i === 3;
const kind = (u: number, v: number) => 2 - Number(edge(u)) - Number(edge(v));
const vertices = Array.from({length:16}, (_,i) => [i%4, i>>2] as const);
const seeds = vertices.flatMap(([u,v]) => [1,2].flatMap(a => [1,2].flatMap(b => {
  if (u+a>3 || v+b>3) return [];
  return [{u,v,a,b,kinds:[kind(u,v), kind(u+a,v), kind(u,v+b)]}];
})));
// Group seeds by their three landmark classes. The old triple loop tested every
// seed and rejected mismatched kinds inside; grouping keeps the same seed order
// per triplet while skipping the incompatible ones entirely.
const seedsByKinds = new Map<number, typeof seeds>();
for (const seed of seeds) {
  const key = seed.kinds[0]! * 9 + seed.kinds[1]! * 3 + seed.kinds[2]!;
  const group = seedsByKinds.get(key);
  if (group) group.push(seed); else seedsByKinds.set(key, [seed]);
}
const valid = (p: {x:number;y:number;confidence:number}) => [p.x,p.y,p.confidence].every(Number.isFinite) && p.confidence >= .5 && p.confidence <= 1;

/** A bounded search for one visible 3×3 face. Landmark classes identify outer
 * corners, edge vertices and interior vertices of a 4×4 vertex lattice.
 * No labels, previous frames or stock geometry enter this fit. */
export function fitLandmarkFace(landmarks: readonly GridLandmark[], stickers: readonly StickerPoint[], scale: number): FaceFit | null {
  const points = landmarks.filter(valid).sort((a,b) => b.confidence-a.confidence).slice(0,30);
  const seen = stickers.filter(valid).slice(0,40);
  if (points.length<5 || seen.length<3) return null;
  type Hit = { u:number;v:number;x:number;y:number;err:number;kind:number };
  const collect = (inv: Homography, tolerance: number) => {
    const slots = new Map<number,Hit>();
    let error = 0;
    for (const p of points) {
      const [x,y]=applyH(inv,p.x/scale,p.y/scale);
      const u=Math.round(x), v=Math.round(y), err=Math.hypot(u-x,v-y);
      if (u<0 || v<0 || u>3 || v>3 || !(err<=tolerance) || kind(u,v)!==p.kind) continue;
      const id=v*4+u, prev=slots.get(id);
      if (!prev || prev.err>err) { slots.set(id,{u,v,x:p.x/scale,y:p.y/scale,err,kind:p.kind}); error+=err-(prev?.err??0); }
    }
    return {hits:[...slots.values()], error};
  };
  const stickerSupport = (inv: Homography) => {
    const cells = new Set<number>();
    for (const p of seen) {
      const [x,y]=applyH(inv,p.x/scale,p.y/scale);
      const u=Math.floor(x),v=Math.floor(y);
      if (u>=0&&u<3&&v>=0&&v<3 && Math.hypot(x-u-.5,y-v-.5)<.31) cells.add(3*v+u);
    }
    return cells.size;
  };
  let best: Homography | null = null, bestScore = -Infinity;
  const tried = new Set<string>();
  for(const p of points) {
    const near=points.filter(q=>q!==p).sort((a,b)=>Math.hypot(a.x-p.x,a.y-p.y)-Math.hypot(b.x-p.x,b.y-p.y)).slice(0,12);
    for(const q of near) for(const r of near) {
      if(q===r) continue;
      const compatible = seedsByKinds.get(p.kind * 9 + q.kind * 3 + r.kind);
      if (!compatible) continue;
      for(const {u,v,a,b} of compatible) {
        const ax=(q.x-p.x)/(a*scale), ay=(q.y-p.y)/(a*scale), bx=(r.x-p.x)/(b*scale), by=(r.y-p.y)/(b*scale);
        const ua=Math.hypot(ax,ay),vb=Math.hypot(bx,by), det=ax*by-ay*bx;
        // Reflection is redundant. Reject near-collinear or severely foreshortened seeds.
        if (det<.32*ua*vb || Math.min(ua,vb)<3 || Math.max(ua,vb)>3.2*Math.min(ua,vb)) continue;
        const ox=p.x/scale-u*ax-v*bx, oy=p.y/scale-u*ay-v*by;
        const inv:Homography=[by/det,-bx/det,(bx*oy-by*ox)/det,-ay/det,ax/det,(ay*ox-ax*oy)/det,0,0,1];
        const rough=collect(inv,.30);
        if(rough.hits.length<5 || !rough.hits.some(h=>h.kind===2) || !rough.hits.some(h=>h.kind!==2) || stickerSupport(inv)<3) continue;
        const key=rough.hits.map(h=>`${h.v*4+h.u}:${h.x},${h.y}`).sort().join(';');
        if(tried.has(key))continue;
        tried.add(key);
        for (const affine of [true,false]) {
          const h=fitHomography(rough.hits,affine);
          if (!h || vertices.some(([x,y])=> h[6]!*x+h[7]!*y+h[8]! < .55 || h[6]!*x+h[7]!*y+h[8]! > 1.65)) continue;
          const hi=invertH(h), refined=collect(hi,.24), supported=stickerSupport(hi);
          if(refined.hits.length<5 || supported<3 || !refined.hits.some(x=>x.kind===2)) continue;
          const score=refined.hits.length+.7*supported-1.6*refined.error-(affine?0:.15);
          if(score>bestScore) { bestScore=score;best=h; }
        }
      }
    }
  }
  if (!best) return null;
  // Fitter expects integer sticker centres; landmarks sit half a cell away.
  const h:Homography=[...best];
  for (let i=0;i<9;i+=3) h[i+2]=h[i+2]!+(h[i]!+h[i+1]!)*.5;
  return {H:h,inliers:[],fixed:true};
}
