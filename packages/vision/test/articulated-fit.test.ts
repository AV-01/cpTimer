import { describe, expect, it } from 'vitest';
import { axisRotation, mulMat, mulVec, type Vec3 } from '../src/sim/math.js';
import { FACE_NORMALS, faceAxes, facing, project, type CubePose } from '../src/cubeFit.js';
import { articulateObservation, fitArticulated, projectWireframe, rebasePose } from '../src/articulated-fit.js';
import type { GridLandmark } from '../src/landmark-grid.js';
import type { StickerPoint } from '../src/weighted-stickers.js';

const size=288;
const base:CubePose={R:mulMat(axisRotation(0,.41),axisRotation(1,-.51)),t:[.14,.11,-9],f:340};
const turned:CubePose={...base,turn:{axis:0,lo:.5,hi:1.5,angle:.45}};
function fixture(p:CubePose){
  const landmarks:GridLandmark[]=[],points:StickerPoint[]=[];
  for(const n of Object.values(FACE_NORMALS)){
    const [a,b]=faceAxes(n);
    for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++){
      const at=(u:number,v:number)=>n.map((k,d)=>1.5*k+u*a[d]!+v*b[d]!) as Vec3;
      const c=at(i,j), t=p.turn;
      const lane=t ? Math.max(-1,Math.min(1,c[t.axis])) : 0;
      const q=t && lane>t.lo && lane<t.hi ? {...p,R:mulMat(p.R,axisRotation(t.axis,t.angle))}:p;
      if(facing(q,n)<.16)continue;
      const [x,y]=project(q,c,size,size);points.push({x,y,color:'R',confidence:.99});
      for(const u of [i-.5,i+.5])for(const v of [j-.5,j+.5]){
        const [xx,yy]=project(q,at(u,v),size,size);
        if(!landmarks.some(l=>Math.hypot(l.x-xx,l.y-yy)<1e-5))landmarks.push({x:xx,y:yy,kind:(2-Number(Math.abs(u)===1.5)-Number(Math.abs(v)===1.5)) as 0|1|2,confidence:.99});
      }
    }
  }
  return {landmarks,points};
}
const frame={width:size,height:size,data:new Uint8ClampedArray(size*size*4)};
describe('cpTimer articulated fit',()=>{
  it('projects all 54 slots and moves only the affected slab',()=>{
    const a=projectWireframe(base,size,size), b=projectWireframe(turned,size,size);
    expect(a).toHaveLength(54);
    expect(new Set(a.map(x=>`${x.face}/${x.cell}`)).size).toBe(54);
    for(let i=0;i<54;i++){
      const x=a[i]!,y=b[i]!;
      if(x.bodyCentre[0]===1 || x.bodyCentre[0]===1.5)expect(x.quad).not.toEqual(y.quad);
      else expect(x.quad).toEqual(y.quad);
    }
    expect(a.filter(x=>x.visible)).toHaveLength(27);
  });
  it('distinguishes a moving layer from a settled view with the same prior',()=>{
    const prior={pose:base,frame:70,transform:[0,0,1,0,0] as const};
    const b=fixture(turned); const a=fixture(base);
    const t=fitArticulated(frame,b.landmarks,b.points,{frame:71,transform:prior.transform,prior});
    const s=fitArticulated(frame,a.landmarks,a.points,{frame:71,transform:prior.transform,prior});
    expect(t?.pose.turn).toBeDefined();
    expect(Math.abs(Math.abs(t!.pose.turn!.angle)-.45)).toBeLessThan(.12);
    expect(s?.pose.turn).toBeUndefined();
  });
  it('keeps the fast points-only fit tracking a turning layer and rejecting a false turn',()=>{
    const prior={pose:base,frame:70,transform:[0,0,1,0,0] as const};
    const b=fixture(turned), a=fixture(base);
    const t=fitArticulated(frame,b.landmarks,b.points,{frame:71,transform:prior.transform,prior,fast:true,lines:false});
    const s=fitArticulated(frame,a.landmarks,a.points,{frame:71,transform:prior.transform,prior,fast:true,lines:false});
    expect(t?.pose.turn).toBeDefined();
    expect(Math.abs(Math.abs(t!.pose.turn!.angle)-.45)).toBeLessThan(.2);
    expect(s?.pose.turn).toBeUndefined();
  });
  it('does not make up a pose for an empty or lost target',()=>{
    expect(fitArticulated(frame,[],[],{frame:0,transform:[0,0,1,0,0]})).toBeNull();
  });
  it('exports a mid-turn observation without reading moving or unseen cells as settled',()=>{
    const b=fixture(turned);
    const obs=articulateObservation({pose:turned,score:.8,gain:.1,matched:18}, b.points, size,size,71,2000);
    expect(obs.midTurn).toBe(true);
    expect(obs.sides.every(s=>s.stickers.length===9)).toBe(true);
    const reads=obs.sides.flatMap(s=>s.stickers).filter(s=>s.color!==null);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.length).toBeLessThan(b.points.length);
    expect(articulateObservation({pose:base,score:.8,gain:0,matched:18},[],size,size,70,1967).sides.flatMap(s=>s.stickers).every(s=>s.color===null)).toBe(true);
  });
  it('exports each visible face area relative to the largest visible face',()=>{
    const b=fixture(base);
    const obs=articulateObservation({pose:base,score:.8,gain:0,matched:18},b.points,size,size,70,1967);
    expect(obs.sides.length).toBeGreaterThanOrEqual(2);
    expect(obs.sides.every(s=>typeof s.view==='number'&&s.view>0&&s.view<=1)).toBe(true);
    expect(Math.max(...obs.sides.map(s=>s.view!))).toBeCloseTo(1);
  });
  it('emits camera-frame motion cues for the fitted moving slab',()=>{
    const identity:CubePose={R:[1,0,0,0,1,0,0,0,1],t:[0,0,-9],f:340,turn:{axis:0,lo:.5,hi:1.5,angle:.45}};
    const obs=articulateObservation({pose:identity,score:.8,gain:.2,matched:18},[],size,size,71,2000);
    expect(obs.midTurn).toBe(true);
    expect(obs.motion).toHaveLength(1);
    expect(obs.motion![0]).toMatchObject({axis:'x',layers:['pos'],direction:1});
    expect(obs.motion![0]!.angleDeg).toBeCloseTo(.45*180/Math.PI);
    expect(obs.motion![0]!.confidence).toBe(1);
  });
  it('reverses slab and turn direction when the body axis points opposite the camera axis',()=>{
    const flipped:CubePose={R:[-1,0,0,0,-1,0,0,0,1],t:[0,0,-9],f:340,turn:{axis:0,lo:.5,hi:1.5,angle:.45}};
    const obs=articulateObservation({pose:flipped,score:.8,gain:.2,matched:18},[],size,size,71,2000);
    expect(obs.motion).toHaveLength(1);
    expect(obs.motion![0]).toMatchObject({axis:'x',layers:['neg'],direction:-1});
  });
  it('preserves the prior projection in source coordinates when the crop translates and zooms',()=>{
    const to=[20,14,1.3,4,8] as const;
    const v:Vec3=[1,-1,1.5];
    const [x,y]=project(base,v,size,size);
    const [a,b]=project(rebasePose(base,[0,0,1,0,0],to,size,size),v,size,size);
    expect(a).toBeCloseTo((x-to[0])*to[2]+to[3]);
    expect(b).toBeCloseTo((y-to[1])*to[2]+to[4]);
  });
});
