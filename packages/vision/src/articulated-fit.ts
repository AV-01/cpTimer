import type { CameraAxis, FrameObservation, MotionCue, RawFrame, SideReading, ViewSide } from '@cube/contracts';
import { descend, faceAxes, FACE_NORMALS, facing, lineScore, poseFromQuad, project, rotDistance, SLABS, toFitImage, type CubePose, type FitImage, type Pt, type SlabTurn } from './cubeFit.js';
import { fitLandmarkFace, type GridLandmark } from './landmark-grid.js';
import type { FaceFit } from './lattice.js';
import { applyH } from './lattice.js';
import { axisRotation, mulMat, mulVec, type Mat3, type Vec3 } from './sim/math.js';
import { cellOf, sideOf } from './sides.js';
import { assignStickerPoints, type StickerPoint, type StickerQuad } from './weighted-stickers.js';

export type CropTransform = readonly [x:number,y:number,scale:number,padX:number,padY:number];
export interface PosePrior { pose: CubePose; frame: number; transform: CropTransform }
export interface ArticulatedPose { pose: CubePose; score: number; gain: number; matched: number }
const faces = Object.entries(FACE_NORMALS);
// All geometry comes from cpTimer's own 3×3 cubie coordinate convention.
const tiles = faces.flatMap(([face,n],f) => {
  const [a,b]=faceAxes(n);
  const at=(u:number,v:number)=>n.map((s,k)=>s*1.5+u*a[k]!+v*b[k]!) as Vec3;
  return Array.from({length:9},(_,cell)=>{
    const u=cell%3-1,v=(cell/3|0)-1;
    return {f,face,cell,n,centre:at(u,v), q:[at(u-.5,v-.5),at(u+.5,v-.5),at(u+.5,v+.5),at(u-.5,v+.5)] as [Vec3,Vec3,Vec3,Vec3]};
  });
});
const lane = (p:Vec3,a:0|1|2) => Math.min(1,Math.max(-1,p[a]));
const inSlab = (p:Vec3,t:Omit<SlabTurn,'angle'>) => lane(p,t.axis)>t.lo && lane(p,t.axis)<t.hi;
const steady = ({turn:_,...p}:CubePose): CubePose => p;
const rotated = (p:CubePose) => p.turn ? {...p,R:mulMat(p.R,axisRotation(p.turn.axis,p.turn.angle))}:p;

export interface ProjectedSticker {
  face: string; cell: number; bodyCentre: Vec3; bodyNormal: Vec3; quad: StickerQuad;
  centre: Pt; visible: boolean; moving: boolean; depth: number;
}
function triangleDepth(at:Pt, q:StickerQuad, depths:number[], a:number,b:number,c:number):number {
  const [x,y]=q[a]!,[u,v]=q[b]!,[s,t]=q[c]!;
  const det=(u-x)*(t-y)-(v-y)*(s-x);
  if(Math.abs(det)<1e-8)return Infinity;
  const r=((at[0]-x)*(t-y)-(at[1]-y)*(s-x))/det, z=((u-x)*(at[1]-y)-(v-y)*(at[0]-x))/det;
  if(r<-.001||z<-.001||r+z>1.001)return Infinity;
  return 1/((1-r-z)/depths[a]!+r/depths[b]!+z/depths[c]!);
}
/** Project all 54 addresses; hide back faces and cells whose centre is behind another cell. */
export function projectWireframe(pose:CubePose,width:number,height:number):ProjectedSticker[] {
  const spin=rotated(pose);
  const expanded=tiles.map(t=>{
    const moving=!!pose.turn && inSlab(t.centre,pose.turn), p=moving?spin:pose;
    const depth=(q:Vec3)=>-(p.R[6]!*q[0]+p.R[7]!*q[1]+p.R[8]!*q[2]+p.t[2]);
    const quad=t.q.map(q=>project(p,q,width,height)) as [Pt,Pt,Pt,Pt];
    return {face:t.face,cell:t.cell,bodyCentre:t.centre,bodyNormal:t.n,moving,quad,depth:depth(t.centre),
      centre:project(p,t.centre,width,height),visible:facing(p,t.n)>.12,depths:t.q.map(depth)};
  });
  return expanded.map(({depths:_,...q},i)=>({...q,visible:q.visible && q.depth>0 && !expanded.some((b,j)=>j!==i && b.visible &&
    Math.min(triangleDepth(q.centre,b.quad,b.depths,0,1,2),triangleDepth(q.centre,b.quad,b.depths,0,2,3)) < q.depth-.035)}));
}

const cubeRotations:Mat3[]=[];
for(const a of [0,1,2])for(const b of [0,1,2]){
  if(a===b)continue;
  const c=3-a-b, parity=(b-a+3)%3===1?1:-1;
  for(const s of [-1,1])for(const t of [-1,1]){
    const r:Mat3=[0,0,0,0,0,0,0,0,0];r[a]=s;r[3+b]=t;r[6+c]=s*t*parity;cubeRotations.push(r);
  }
}
function nearestOrientation(r:Mat3):Mat3 {
  const score=(m:Mat3)=>m.reduce((s,v,i)=>s+r[i]!*v,0);
  return cubeRotations.reduce((a,b)=>score(a)>=score(b)?a:b);
}
/** Residual rotation after snapping the shared cube coordinate grid. */
export function cameraResidual(r:Mat3):Mat3 {
  const q=nearestOrientation(r);
  return mulMat(r,[q[0]!,q[3]!,q[6]!,q[1]!,q[4]!,q[7]!,q[2]!,q[5]!,q[8]!]);
}
export function rotationVector(r:Mat3):[number,number,number]{
  const theta=Math.acos(Math.max(-1,Math.min(1,(r[0]!+r[4]!+r[8]!-1)/2)));
  if(theta<1e-6)return[(r[7]!-r[5]!)/2,(r[2]!-r[6]!)/2,(r[3]!-r[1]!)/2];
  const k=theta/(2*Math.sin(theta));return[(r[7]!-r[5]!)*k,(r[2]!-r[6]!)*k,(r[3]!-r[1]!)*k];
}

export function articulateObservation(fit:ArticulatedPose, points:readonly StickerPoint[], w:number,h:number,frame:number,tMs:number,
                                      grid=projectWireframe(fit.pose,w,h)):FrameObservation {
  const orient=nearestOrientation(fit.pose.R);
  // Match across all visible cells before dropping the moving cells, so their
  // detector points do not spill into overlapping stationary cells.
  const live=grid.filter(s=>s.visible && s.centre[0]>=0 && s.centre[0]<w && s.centre[1]>=0 && s.centre[1]<h);
  const reads=assignStickerPoints(live.map(s=>s.quad),points);
  const sides=new Map<ViewSide,SideReading>();
  const areas=new Map<ViewSide,number>();
  for(const s of live){
    const side=sideOf(mulVec(orient,s.bodyNormal));
    const area=Math.abs(s.quad.reduce((sum,p,i)=>sum+p[0]*s.quad[(i+1)%4]![1]-p[1]*s.quad[(i+1)%4]![0],0))/2;
    areas.set(side,(areas.get(side)??0)+area);
  }
  const maxArea=Math.max(0,...areas.values());
  for(const [i,s] of live.entries()){
    if(s.moving)continue;
    const side=sideOf(mulVec(orient,s.bodyNormal));
    let dest=sides.get(side);
    if(!dest){dest={side,stickers:Array.from({length:9},()=>({color:null,confidence:0})),view:maxArea>0?(areas.get(side)??0)/maxArea:0};sides.set(side,dest);}
    const cell=cellOf(side,mulVec(orient,s.bodyCentre.map(x=>Math.max(-1,Math.min(1,x))) as Vec3));
    dest.stickers[cell]=reads[i]!;
  }
  const motion=motionCue(fit.pose);
  return {frame,tMs,cubeFound:live.length>0,midTurn:!!fit.pose.turn,sides:[...sides.values()],...(motion?{motion:[motion]}:{})};
}

function motionCue(pose:CubePose):MotionCue|undefined {
  const turn=pose.turn;
  if(!turn)return undefined;
  const angleDeg=turn.angle*180/Math.PI;
  const confidence=Math.max(0,Math.min(1,(Math.abs(angleDeg)-6)/14));
  if(confidence===0)return undefined;
  const bodyAxis:Vec3=[0,0,0];bodyAxis[turn.axis]=1;
  const cameraAxis=mulVec(nearestOrientation(pose.R),bodyAxis);
  const index=cameraAxis.reduce((best,value,i)=>Math.abs(value)>Math.abs(cameraAxis[best]!)?i:best,0);
  const sign=Math.sign(cameraAxis[index]!)||1;
  const names=['x','y','z'] as const;
  const layers=[-1,0,1]
    .filter(layer=>layer>turn.lo&&layer<turn.hi)
    .map(layer=>layer*sign<-.5?'neg':layer*sign>.5?'pos':'mid' as const);
  const order={neg:0,mid:1,pos:2};
  layers.sort((a,b)=>order[a]-order[b]);
  if(!layers.length)return undefined;
  return {axis:names[index] as CameraAxis,layers,direction:angleDeg*sign>0?1:-1,angleDeg:angleDeg*sign,confidence};
}

interface Vertex { v:Vec3; kind:number; normals:number; moving:number }
function topology(turn?:Omit<SlabTurn,'angle'>):Vertex[] {
  const vs=new Map<string,Vertex>();
  for(const t of tiles){
    const moving=Number(!!turn&&inSlab(t.centre,turn));
    for(const v of t.q){
      const key=v.join(',')+':'+moving;
      const old=vs.get(key);
      if(old)old.normals|=1<<t.f;
      else vs.set(key,{v,kind:3-v.filter(x=>Math.abs(x)===1.5).length,normals:1<<t.f,moving});
    }
  }
  return [...vs.values()];
}
const rigidVertices=topology();
const candidates=SLABS.map(slab=>({slab,verts:topology(slab)}));
const turnKey=(t:Omit<SlabTurn,'angle'>)=>`${t.axis}/${t.lo}/${t.hi}`;
const byTurn=new Map(candidates.map(a=>[turnKey(a.slab),a.verts]));
const good=(p:{confidence:number;x:number;y:number})=>p.confidence>=.50 && p.confidence<=1 && Number.isFinite(p.x) && Number.isFinite(p.y);

/** Express yesterday's crop-space camera in today's crop. The projection is identical in source pixels. */
export function rebasePose(p:CubePose, from:CropTransform, to:CropTransform, w:number,h:number):CubePose {
  const k=to[2]/from[2];
  const originX=(from[0]-to[0])*to[2]+to[3]-from[3]*k;
  const originY=(from[1]-to[1])*to[2]+to[4]-from[4]*k;
  // Crop translation changes the camera principal point, not the physical pose.
  const f=p.f*k;
  const principal=p.principal??[w/2,h/2];
  return {...steady(p),f,principal:[k*principal[0]+originX,k*principal[1]+originY]};
}

/** Recover a single articulated cube from typed landmarks plus colour-centre positions.
 * Colour names never enter the geometry objective. A previous frame is only a
 * seed and a weak tie-breaker, not permission to emit an unsupported grid. */
export function fitArticulated(frame:RawFrame, landmarks:readonly GridLandmark[], stickers:readonly StickerPoint[], options:{frame:number;transform:CropTransform;prior?:PosePrior;fast?:boolean;lines?:boolean}):ArticulatedPose|null {
  const ls=landmarks.filter(good).sort((a,b)=>b.confidence-a.confidence).slice(0,42);
  const ss=stickers.filter(good).slice(0,32);
  if(ls.length<5 || ss.length<3)return null;
  const w=frame.width,h=frame.height;
  const near=options.prior && options.frame>options.prior.frame && options.frame-options.prior.frame<=2
    ? rebasePose(options.prior.pose,options.prior.transform,options.transform,w,h):undefined;
  let img:FitImage|undefined;
  const getImg=()=>img??(img=toFitImage(frame.data,w,h,4));
  const linesEnabled=options.lines!==false;
  const evaluate=(p:CubePose, stats?:{matched:number;reads:number}, useLines=true):number=>{
    if(p.t[2]>-2.8||p.t[2]<-150||p.f<80||p.f>3500||Math.abs(p.turn?.angle??0)>.82)return -1;
    const rs=[p,rotated(p)];
    const visible=rs.map(r=>faces.reduce((m,[,n],i)=>m|(facing(r,n)>.13?1<<i:0),0));
    const verts=p.turn?byTurn.get(turnKey(p.turn))??rigidVertices:rigidVertices;
    const groups:Pt[][]=[[],[],[],[]];
    for(const v of verts)if(visible[v.moving]!&v.normals)groups[v.kind]!.push(project(rs[v.moving]!,v.v,w,h));
    for(const tile of tiles){
      const m=Number(!!p.turn&&inSlab(tile.centre,p.turn));
      if(visible[m]!&(1<<tile.f))groups[3]!.push(project(rs[m]!,tile.centre,w,h));
    }
    const pitch=p.f/-p.t[2];
    const tally=(ps:readonly {x:number;y:number;confidence:number;kind?:number}[], isSticker:boolean)=>{
      const used=[[],[],[],[]] as number[][];
      for(const d of ps){
        const k=isSticker?3:d.kind!, candidates=groups[k]!;
        let best=-1, d2=(pitch*(isSticker?.55:.45))**2;
        const max=d2;
        for(let i=0;i<candidates.length;i++){
          const q=candidates[i]!, e=(q[0]-d.x)**2+(q[1]-d.y)**2;
          if(e<d2){d2=e;best=i;}
        }
        if(best>=0)used[k]![best]=Math.max(used[k]![best]??0,(1-d2/max)*d.confidence);
      }
      const flat=used.flat().filter(Number.isFinite);
      return {value:flat.reduce((a,b)=>a+b,0)/ps.length,count:flat.filter(x=>x>.48).length};
    };
    const l=tally(ls,false), s=tally(ss,true);
    if(stats){stats.matched=l.count;stats.reads=s.count;}
    const base=.76*l.value+.24*s.value;
    const continuity=near?.R ? .012*Math.min(1,rotDistance(near.R,p.R)) : 0;
    if(!useLines||!linesEnabled)return base-continuity;
    const lines=lineScore(getImg(),p,{perCell:1,cells:.3,outline:1.2});
    return base+(Number.isFinite(lines)?.06*lines:0)-continuity;
  };
  let grid:FaceFit|null=null, gridComputed=false;
  const getGrid=()=>{
    if(!gridComputed){ gridComputed=true; grid=fitLandmarkFace(ls,ss,1); }
    return grid;
  };
  const nearStats={matched:0,reads:0};
  const nearScore=near?evaluate(near,nearStats):null;
  const finalize=(winner:{pose:CubePose;score:number}, gain:number):ArticulatedPose|null=>{
    const stats={matched:0,reads:0}; evaluate(winner.pose,stats);
    if(winner.score<.28||stats.matched<5||stats.reads<3)return null;
    return {pose:winner.pose,score:winner.score,gain,matched:stats.matched};
  };

  if(options.fast && near && nearScore!==null){
    const pitch=near.f/-near.t[2];
    const nearGood=nearScore>=.86 && nearStats.matched>=8 && nearStats.reads>=8;
    if(nearGood){
      const refined=descend(near,evaluate,[.08,.08,.08,pitch*.12,pitch*.12,.05,0],1/2,18);
      const result=finalize(refined,0);
      if(result)return result;
    }
    // Mid-turn or recovery. Start from the prior pose; only pay for the
    // landmark homography search when tracking has genuinely lost the cube.
    const starts:CubePose[]=[near];
    const weak=nearScore<.38;
    if(weak){
      const g=getGrid();
      if(g){
        const quad=[[-.5,-.5],[2.5,-.5],[2.5,2.5],[-.5,2.5]].map(([u,v])=>applyH(g.H,u!,v!));
        starts.push(...poseFromQuad(quad,w,h,near.f));
      }
    }
    const refinedStarts=starts.map(p=>descend(p,evaluate,[.12,.12,.12,pitch*.2,pitch*.2,.09,0],1/2,weak?55:70)).sort((a,b)=>b.score-a.score);
    const best=refinedStarts[0]!;
    const screened:{pose:CubePose;score:number}[]=[];
    const angles=[-.70,-.47,-.25,.25,.47,.70];
    for(const start of refinedStarts.slice(0,2)){
      for(const {slab} of candidates)for(const angle of angles){
        const pose={...start.pose,turn:{...slab,angle}};
        screened.push({pose,score:evaluate(pose,undefined,false)});
      }
    }
    // Keep the best coarse angle for every slab/sign, then pay for image-line
    // scoring on those candidates instead of on every angle.
    const coarseBest=new Map<string,{pose:CubePose;score:number}>();
    for(const x of screened){
      const t=x.pose.turn!;const key=`${turnKey(t)}/${Math.sign(t.angle)}`;
      const prev=coarseBest.get(key);
      if(!prev||x.score>prev.score)coarseBest.set(key,x);
    }
    const shortlist=[...coarseBest.values()];
    if(linesEnabled)for(const x of shortlist)x.score=evaluate(x.pose);
    shortlist.sort((a,b)=>b.score-a.score);
    const top=shortlist.slice(0,2);
    const refinedTurns=top.map(x=>descend(x.pose,evaluate,[.074,.074,.074,pitch*.12,pitch*.12,.06,.10,.13],1/2,60)).sort((a,b)=>b.score-a.score);
    const turnBest=refinedTurns[0];
    const gain=(turnBest?.score??best.score)-best.score;
    const winner=turnBest&&gain>.041&&Math.abs(turnBest.pose.turn?.angle??0)>.15?turnBest:best;
    const result=finalize(winner,gain);
    if(result)return result;
  }

  // Original full search: first frame, recovery, web callers and failed fast fits.
  const starts:CubePose[]=[];
  if(near)starts.push(near);
  const g=getGrid();
  if(g){
    const quad=[[-.5,-.5],[2.5,-.5],[2.5,2.5],[-.5,2.5]].map(([u,v])=>applyH(g.H,u!,v!));
    starts.push(...poseFromQuad(quad,w,h,near?.f??w*1.6));
  }
  if(!starts.length)return null;
  const pitch=starts[0]!.f/-starts[0]!.t[2];
  const steps=[.12,.12,.12,pitch*.20,pitch*.20,.09,.13,0];
  const refined=starts.map(p=>descend(p,evaluate,steps,1/8,230)).sort((a,b)=>b.score-a.score);
  const best=refined[0]!;
  const startsTurn=refined.slice(0,2).map(x=>x.pose);
  if(near)startsTurn.push(near);
  const tested=startsTurn.flatMap(start=>candidates.flatMap(({slab})=>[-.70,-.47,-.25,.25,.47,.70].map(angle=>{
    const pose={...start,turn:{...slab,angle}};return {pose,score:evaluate(pose)};
  }))).sort((a,b)=>b.score-a.score);
  const distinct=new Set<string>();
  const turnBest=tested.filter(x=>{
    const t=x.pose.turn,key=`${turnKey(t)}/${Math.sign(t.angle)}`;
    if(distinct.has(key))return false;distinct.add(key);return true;
  }).slice(0,5).map(x=>descend(x.pose,evaluate,[.074,.074,.074,pitch*.12,pitch*.12,.06,.10,.13],1/10,280)).sort((a,b)=>b.score-a.score)[0];
  const gain=(turnBest?.score??best.score)-best.score;
  const winner=turnBest&&gain>.041&&Math.abs(turnBest.pose.turn?.angle??0)>.15?turnBest:best;
  return finalize(winner,gain);
}
