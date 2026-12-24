import { ALL_FORMATS, BlobSource, VideoSampleSink, Input } from 'mediabunny';
import type * as OrtModule from 'onnxruntime-web/webgpu';
import type { FrameObservation } from '@cube/contracts';
import { ModelObservationTracker, MODEL_CROP_SIDE } from '../../../vision/src/model-observation.js';
import { readCubeBoxes, readPoseOutput } from '../../../vision/src/model-tensors.js';
import { letterboxRgba, paddedCropLetterboxRgba } from '../../../vision/src/model-image.js';
import { MovingTarget } from '../../../vision/src/model-target.js';
import { downloadStockModels } from './model-download.js';
import { requestWebGpuAdapter } from './webgpu-diagnostics.js';

type BrowserModelBackend = 'webgpu' | 'wasm';
type BrowserOrt = typeof OrtModule;

async function loadOrtRuntime(backend: BrowserModelBackend): Promise<BrowserOrt> {
  // Keep the JS loader paired with its matching WASM binaries. Bundling its
  // Emscripten worker through Vite changes how it resolves the runtime ABI.
  const runtimeRoot = new URL(import.meta.env.BASE_URL + 'vendor/ort/', location.origin).href;
  const runtimeEntry = runtimeRoot + (backend === 'webgpu'
    ? 'ort.webgpu.bundle.min.mjs'
    : 'ort.wasm.bundle.min.mjs');
  const ort = await import(/* @vite-ignore */ runtimeEntry) as BrowserOrt;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = runtimeRoot;
  return ort;
}

async function openSessions(
  ort: BrowserOrt,
  provider: BrowserModelBackend,
  boxBytes: Uint8Array,
  poseBytes: Uint8Array,
) {
  const box = await ort.InferenceSession.create(boxBytes!, {executionProviders:[provider]});
  try {
    const pose = await ort.InferenceSession.create(poseBytes!, {executionProviders:[provider]});
    console.info(`Browser reconstruction: using ${provider === 'webgpu' ? 'WebGPU' : 'CPU WASM'} backend.`);
    return {ort,box,pose,backend:provider,release:async()=>{try{await pose.release();}finally{await box.release();}}};
  } catch(error) {
    await box.release();
    throw error;
  }
}

export async function loadBrowserModelSessions(
  progress: (name: string, fraction: number, attempt: number, source: 'network' | 'cache') => void,
) {
  const [boxBytes,poseBytes]=await downloadStockModels(progress);
  let webgpuError: unknown;
  const { adapter, error: adapterError } = await requestWebGpuAdapter();
  if (adapter) {
    try {
      const ort = await loadOrtRuntime('webgpu');
      // Reuse the adapter we already obtained. Safari may reject ORT's own
      // second requestAdapter call and silently force a slow WASM fallback.
      ort.env.webgpu.adapter = adapter;
      return await openSessions(ort, 'webgpu', boxBytes!, poseBytes!);
    } catch(error) {
      webgpuError = error;
      console.warn('Browser reconstruction: WebGPU setup failed; falling back to CPU WASM.', error);
    }
  } else if (adapterError) {
    webgpuError = new Error(adapterError);
    console.warn('Browser reconstruction: WebGPU adapter unavailable; falling back to CPU WASM.', adapterError);
  }
  try {
    const ort = await loadOrtRuntime('wasm');
    const sessions = await openSessions(ort, 'wasm', boxBytes!, poseBytes!);
    return webgpuError
      ? { ...sessions, webgpuError: webgpuError instanceof Error ? webgpuError.message : String(webgpuError) }
      : sessions;
  } catch(error) {
    if (webgpuError) {
      const webgpuMessage = webgpuError instanceof Error ? webgpuError.message : String(webgpuError);
      const cpuMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`WebGPU failed (${webgpuMessage}) and the CPU fallback failed (${cpuMessage}).`);
    }
    throw error;
  }
}

/**
 * Human turns and useful settled poses are well below 30 observations a
 * second. WebGPU samples a 60/120 fps clip at 30 fps; the slower CPU fallback
 * samples at 15 fps to halve inference work. Timestamps stay on the clip clock.
 */
const WEBGPU_SAMPLE_INTERVAL_MS = 1000 / 30;
const CPU_SAMPLE_INTERVAL_MS = 1000 / 15;

export async function observeBrowserVideo(
  blob: Blob, startMs: number, stopMs: number,
  progress: (modelName: string, fraction: number, attempt: number, source: 'network' | 'cache') => void,
  videoProgress: (fraction: number) => void,
  onBackend?: (backend: BrowserModelBackend, webgpuError?: string) => void,
): Promise<FrameObservation[]> {
  if (![startMs,stopMs].every(Number.isFinite) || startMs<0 || stopMs<=startMs) throw new Error('Invalid solve video time range.');
  const models=await loadBrowserModelSessions(progress);
  const {ort,box,pose,backend}=models;
  onBackend?.(backend, 'webgpuError' in models ? models.webgpuError : undefined);
  const sampleIntervalMs = backend === 'wasm' ? CPU_SAMPLE_INTERVAL_MS : WEBGPU_SAMPLE_INTERVAL_MS;
  let input: Input | undefined;
  try {
    input=new Input({source:new BlobSource(blob),formats:ALL_FORMATS});
    try{
      const track=await input.getPrimaryVideoTrack();
      if(!track||!await track.canDecode())throw new Error('This browser cannot decode the recorded video.');
      const pts0=await track.getFirstTimestamp();
      const sink=new VideoSampleSink(track,{hardwareAcceleration:'prefer-software'});
      const tracker=new ModelObservationTracker(), selector=new MovingTarget(), result:FrameObservation[]=[];
      const det=new OffscreenCanvas(640,640);
      const raw = new OffscreenCanvas(1,1);
      const display = new OffscreenCanvas(1,1);
      const frameCanvas = new OffscreenCanvas(1,1);
      let canvasFrameFallback = false;
      let observedFrame = 0, lastSampledAt = -Infinity;
      let detected = 0, pointCount = 0, landmarkCount = 0, peakBox = 0, peakPose = 0;
      async function run<T>(model:typeof pose, pixels:Uint8ClampedArray, edge:number, decode:(data:Float32Array,dims:readonly number[])=>T){
        const size=edge*edge, channels=new Float32Array(3*size);
        for(let i=0;i<size;i++)for(let k=0;k<3;k++)channels[k*size+i]=pixels[4*i+k]!/255;
        const tensor=new ort.Tensor('float32',channels,[1,3,edge,edge]);
        try{
          const outputs=await model.run({[model.inputNames[0]!]:tensor});
          try{
            const output=outputs[model.outputNames[0]!];
            if(!(output?.data instanceof Float32Array))throw new Error('Unexpected ONNX output type.');
            return decode(output.data,output.dims);
          } finally { for(const output of Object.values(outputs))output.dispose(); }
        } finally { tensor.dispose(); }
      }
      // Decode only the requested solve window. Samples outside it must not pay
      // for model inference (a phone recording can contain a long inspection).
      for await(const sample of sink.samples(pts0 + Math.max(0, startMs) / 1000)){
        const tMs=Math.max(0,(sample.timestamp-pts0)*1000);
        if (tMs < startMs - 0.5) { sample.close(); continue; }
        if (tMs > stopMs + 0.5) { sample.close(); break; }
        if (tMs - lastSampledAt < sampleIntervalMs) { sample.close(); continue; }
        lastSampledAt = tMs;
        const frameIndex=observedFrame++;
        let image: {width:number;height:number;data:Uint8ClampedArray};
        let bytes!: Uint8ClampedArray<ArrayBuffer>;
        try {
          const {width, height} = sample.visibleRect;
          if (width < 16 || height < 16 || width * height > 3840 * 2160) throw new Error('Unsupported decoded video size.');
          const videoFrame = sample.toVideoFrame();
          try {
            if (!canvasFrameFallback) {
              try {
                bytes = new Uint8ClampedArray(width * height * 4);
                await videoFrame.copyTo(bytes, {format:'RGBA', layout:[{offset:0,stride:width*4}]});
              } catch (error) {
                canvasFrameFallback = true;
                console.info('Browser reconstruction: VideoFrame.copyTo RGBA unavailable; painting decoded frames to a canvas instead.', error);
              }
            }
            if (canvasFrameFallback) {
              if (frameCanvas.width !== width || frameCanvas.height !== height) {
                frameCanvas.width = width; frameCanvas.height = height;
              }
              const frameContext = frameCanvas.getContext('2d',{willReadFrequently:true})!;
              frameContext.drawImage(videoFrame, 0, 0, width, height);
              bytes = frameContext.getImageData(0,0,width,height).data;
            }
            image = {width,height,data:bytes};
            if (frameIndex === 0) console.info('Browser reconstruction: decoded pixel', Array.from(bytes.slice(bytes.length >>> 1,(bytes.length >>> 1)+12)));
          } finally { videoFrame.close(); }
          if (!sample.rotation && !sample.flip && width === sample.displayWidth && height === sample.displayHeight) {
            // Keep the exact VideoFrame RGBA bytes for deterministic model resampling.
          } else {
            if (raw.width !== width || raw.height !== height) { raw.width = width; raw.height = height; }
            raw.getContext('2d',{willReadFrequently:true})!.putImageData(new ImageData(bytes,width,height),0,0);
            if (display.width !== sample.displayWidth || display.height !== sample.displayHeight) {
              display.width = sample.displayWidth; display.height = sample.displayHeight;
            }
            const ctx=display.getContext('2d',{willReadFrequently:true})!;
            ctx.resetTransform(); ctx.clearRect(0,0,display.width,display.height);
            ctx.translate(display.width/2,display.height/2);
            if(sample.flip) ctx.scale(-1,1);
            ctx.rotate(sample.rotation*Math.PI/180);
            ctx.drawImage(raw,-sample.squarePixelWidth/2,-sample.squarePixelHeight/2,sample.squarePixelWidth,sample.squarePixelHeight);
            image={width:display.width,height:display.height,data:ctx.getImageData(0,0,display.width,display.height).data};
          }
        } finally { sample.close(); }
        const {width,height}=image;
        const d=letterboxRgba(image,det.width);
        if(frameIndex===0) console.info("Browser reconstruction: first frame", width, height, Array.from(d.pixels.slice((320*640+320)*4,(320*640+324)*4)));
        const boxes=await run(box,d.pixels,640,(data,dims)=>{ for(let i=4*dims[2]!;i<data.length;i++) peakBox=Math.max(peakBox,data[i]!); return readCubeBoxes(data,dims,d.transform); });
        const chosen=selector.choose(image.data,width,height,boxes.map(({rect,score})=>({box:rect,score})));
        if(!chosen){const observation=tracker.process({frame:frameIndex,tMs,box:null,points:[]}).observation;if(tMs>=startMs&&tMs<=stopMs)result.push(observation);continue;}
        detected++;
        const [l,t,r,b]=chosen;
        const z=paddedCropLetterboxRgba(image,chosen,256);
        const q=paddedCropLetterboxRgba(image,chosen,MODEL_CROP_SIDE);
        const {points,landmarks}=await run(pose,z.pixels,256,(data,dims)=>{ for(let i=4*dims[2]!;i<13*dims[2]!;i++) peakPose=Math.max(peakPose,data[i]!); return readPoseOutput(data,dims,z.transform); });
        pointCount += points.length;
        landmarkCount += landmarks.length;
        const position=<T extends {x:number;y:number}>(p:T):T=>({...p,x:p.x*q.transform.scale+q.transform.x,y:p.y*q.transform.scale+q.transform.y});
        const {observation}=tracker.process({frame:frameIndex,tMs,box:chosen,points:points.map(position),landmarks:landmarks.map(position),rgba:q.pixels,
          cropTransform:[...q.origin,q.transform.scale,q.transform.x,q.transform.y]});
        const cameraObservation = {...observation,cubeBox:{x:l/width,y:t/height,w:(r-l)/width,h:(b-t)/height}};
        if(tMs>=startMs&&tMs<=stopMs){result.push(cameraObservation);videoProgress(Math.min(1,Math.max(0,(tMs-startMs)/(stopMs-startMs))));}
      }
      console.info('Browser reconstruction: model reads', {detected, pointCount, landmarkCount, peakBox, peakPose});
      if(!result.length)throw new Error('No decodable frames in the solve window.');
      return result;
    }finally{input?.dispose();}
  }finally{await models.release();}
}
