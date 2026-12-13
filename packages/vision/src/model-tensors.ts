import type { GridLandmark } from './landmark-grid.js';
import type { StickerPoint } from './weighted-stickers.js';

type Box = [number,number,number,number];
export interface Letterbox { scale: number; x: number; y: number; width: number; height: number }
interface Candidate { box: Box; score: number; label: number; ordinal: number; point?: [number,number] }
const COLOURS = ['W','Y','O','R','B','G'] as const;

function count(data: Float32Array, dims: readonly number[], channels: number) {
  if (dims.length !== 3 || dims[0] !== 1 || dims[1] !== channels || !Number.isSafeInteger(dims[2]) || dims[2]! <= 0 || data.length !== channels * dims[2]!) throw new Error('Unexpected model output shape');
  return dims[2]!;
}
function nms(rows: Candidate[], threshold: number, limit: number) {
  const keep: Candidate[] = [];
  const sorted = rows.sort((a,b)=> b.score-a.score || a.ordinal-b.ordinal).slice(0,limit);
  for (const row of sorted) {
    const [x,y,w,h]=row.box;
    if (keep.some(({label,box:[a,b,c,d]}) => {
      if (label !== row.label) return false;
      const intersection = Math.max(0,Math.min(x+w,a+c)-Math.max(x,a))*Math.max(0,Math.min(y+h,b+d)-Math.max(y,b));
      return intersection/(w*h+c*d-intersection)>threshold;
    })) continue;
    keep.push(row);
  }
  return keep;
}
function readRows(data: Float32Array, dims: readonly number[], channels: number, map: (v:number[], i:number)=>Candidate|undefined) {
  const n=count(data,dims,channels);
  const out: Candidate[]=[];
  for(let i=0;i<n;i++){
    const row=Array.from({length:channels},(_, c)=>data[c*n+i]!);
    if(row.some(v=>!Number.isFinite(v)) || row[2]!<=0 || row[3]!<=0)continue;
    const hit=map(row,i);
    if(hit)out.push(hit);
  }
  return out;
}
function box(v:number[]): Box {
  const [x,y,w,h]=v as Box;
  return [x-w/2,y-h/2,w,h];
}
function unbox(x:number,y:number,t:Letterbox): [number,number] { return [(x-t.x)/t.scale,(y-t.y)/t.scale]; }

export function readCubeBoxes(data:Float32Array,dims:readonly number[],t:Letterbox) {
  return nms(readRows(data,dims,5,(v,i)=>v[4]!>=.42?{box:box(v),label:0,score:v[4]!,ordinal:i}:undefined),.44,20)
    .flatMap(({box:[x,y,w,h],score})=>{
      const [a,b]=unbox(x,y,t),[c,d]=unbox(x+w,y+h,t);
      const rect:Box=[Math.round(Math.max(0,a)),Math.round(Math.max(0,b)),Math.round(Math.min(t.width,c)),Math.round(Math.min(t.height,d))];
      return rect[2]-rect[0]>=12 && rect[3]-rect[1]>=12 ? [{ rect, score }] : [];
    });
}

export function readPoseOutput(data:Float32Array,dims:readonly number[],t:Letterbox): {points:StickerPoint[];landmarks:GridLandmark[]} {
  const hits=readRows(data,dims,16,(v,i)=>{
    let label=0;
    for(let k=1;k<9;k++)if(v[4+k]!>v[4+label]!)label=k;
    const score=v[4+label]!;
    if(score<.5||v[15]!<.55)return;
    const point=unbox(v[13]!,v[14]!,t);
    if(point[0]<0||point[1]<0||point[0]>=t.width||point[1]>=t.height)return;
    return {box:box(v),score,label,point,ordinal:i};
  });
  const points=nms(hits.filter(v=>v.label>=3),.42,150).map(v=>({x:v.point![0],y:v.point![1],confidence:v.score,color:COLOURS[v.label-3]!}));
  const landmarks=nms(hits.filter(v=>v.label<3),.42,100).map(v=>({x:v.point![0],y:v.point![1],confidence:v.score,kind:v.label as GridLandmark['kind']}));
  return {points,landmarks};
}
