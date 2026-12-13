import { expect,it } from 'vitest';
import {readCubeBoxes,readPoseOutput} from '../src/model-tensors.js';
const transpose=(rows:number[][])=>new Float32Array(rows[0]!.flatMap((_,i)=>rows.map(r=>r[i]!)));
const transform={scale:2,x:12,y:6,width:100,height:80};
it('unletterboxes and suppresses duplicate cube boxes',()=>{
 const t=transpose([[32,36,24,24,.85],[33,36,24,24,.70],[72,66,36,40,.92],[54,54,40,40,.1]]);
 expect(readCubeBoxes(t,[1,5,4],transform).map(x=>x.rect)).toEqual([[21,20,39,40],[4,9,16,21]]);
});
it('uses class-specific suppression and preserves landmark points',()=>{
 const row=(label:number,score:number,presence:number)=>[28,36,20,20,...Array.from({length:9},(_,i)=>label===i?score:0),32,36,presence];
 const t=transpose([row(4,.9,.9),row(4,.7,.9),row(0,.7,.8),row(3,.8,.3)]);
 const {points,landmarks}=readPoseOutput(t,[1,16,4],transform);
 expect(points.map(({x,y,color})=>({x,y,color}))).toEqual([{x:10,y:15,color:'Y'}]);
 expect(landmarks.map(({x,y,kind})=>({x,y,kind}))).toEqual([{x:10,y:15,kind:0}]);
 expect(()=>readPoseOutput(t,[1,17,4],transform)).toThrow('Unexpected model output shape');
});
