import type { FrameObservation } from '@cube/contracts';
import type { StickerPoint } from './weighted-stickers.js';
import type { GridLandmark } from './landmark-grid.js';
import { articulateObservation, cameraResidual, fitArticulated, projectWireframe, rotationVector, type ArticulatedPose, type CropTransform, type PosePrior, type ProjectedSticker } from './articulated-fit.js';

export const MODEL_CROP_SIDE = 288;
const side = MODEL_CROP_SIDE;
export interface ModelPacket {
  frame: number; tMs: number; box: null | [number, number, number, number];
  points: StickerPoint[]; landmarks?: GridLandmark[]; rgba?: Uint8ClampedArray; cropTransform?: CropTransform;
}
export interface ModelFrame { observation: FrameObservation; modelPoints: number; targetFound: boolean;
  geometry?: { fit: ArticulatedPose; stickers: ProjectedSticker[]; crop: CropTransform } }

export class ModelObservationTracker {
  private prior?: PosePrior;
  reset(){this.prior=undefined;}
  process(p:ModelPacket, options?:{fast?:boolean;lines?:boolean}):ModelFrame {
    if(!p.box){this.reset();return{observation:{frame:p.frame,tMs:p.tMs,cubeFound:false,sides:[]},modelPoints:0,targetFound:false};}
    const bytes=p.rgba;if(bytes?.length!==side*side*4)throw new Error('Invalid model crop size');
    const transform=p.cropTransform;if(!transform||transform.length!==5||!transform.every(Number.isFinite)||transform[2]<=0)throw new Error('Invalid pose crop transform');
    const frame={width:side,height:side,data:bytes};
    const fit=fitArticulated(frame,p.landmarks??[],p.points,{frame:p.frame,transform,...(this.prior?{prior:this.prior}:{}),...(options?.fast?{fast:true}:{}),...(options?.lines===false?{lines:false}:{})});
    if(!fit)return{observation:{frame:p.frame,tMs:p.tMs,cubeFound:false,sides:[]},modelPoints:p.points.length,targetFound:true};
    this.prior={pose:fit.pose,frame:p.frame,transform};const stickers=projectWireframe(fit.pose,side,side);
    const residual=cameraResidual(fit.pose.R);
    const rvec=rotationVector(residual);
    const xs=stickers.flatMap(s=>s.visible?s.quad.map(p=>p[0]):[]),ys=stickers.flatMap(s=>s.visible?s.quad.map(p=>p[1]):[]);
    const cameraBox=xs.length&&ys.length?{x:Math.min(...xs)/side,y:Math.min(...ys)/side,w:(Math.max(...xs)-Math.min(...xs))/side,h:(Math.max(...ys)-Math.min(...ys))/side}:undefined;
    const observation=articulateObservation(fit,p.points,side,side,p.frame,p.tMs,stickers) as FrameObservation & {poseRvec:number[];cubeBox?:typeof cameraBox};
    observation.poseRvec=rvec;if(cameraBox)observation.cubeBox=cameraBox;
    return{observation,modelPoints:p.points.length,targetFound:true,geometry:{fit,stickers,crop:transform}};
  }
}
