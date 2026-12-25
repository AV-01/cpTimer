import { ALL_FORMATS, BlobSource, VideoSampleSink, Input } from 'mediabunny';
import type { FrameObservation } from '@cube/contracts';
import { createVisionWorker, type VisionBackend, type VisionWorkerHandle } from './browser-vision-client.js';

/**
 * Human turns and useful settled poses are well below 30 observations a
 * second. WebGPU targets 20 observations/sec; the slower CPU fallback samples
 * at 15 fps. Timestamps stay on the clip clock. Safari's canvas frame path also
 * caps the transferred frame's long side, so the worker never resamples a full
 * 1080p/4K phone recording just to build a 640 px model input.
 */
const WEBGPU_SAMPLE_INTERVAL_MS = 1000 / 20;
const CPU_SAMPLE_INTERVAL_MS = 1000 / 15;
const MAX_FRAME_SIDE = 720;

export async function observeBrowserVideo(
  blob: Blob, startMs: number, stopMs: number,
  progress: (modelName: string, fraction: number, attempt: number, source: 'network' | 'cache') => void,
  videoProgress: (fraction: number) => void,
  onBackend?: (backend: VisionBackend, webgpuError?: string) => void,
): Promise<FrameObservation[]> {
  if (![startMs, stopMs].every(Number.isFinite) || startMs < 0 || stopMs <= startMs) throw new Error('Invalid solve video time range.');
  let input: Input | undefined;
  let vision: VisionWorkerHandle | undefined;
  let pending: { promise: Promise<FrameObservation>; tMs: number } | undefined;
  try {
    vision = await createVisionWorker({ mode: 'video', progress });
    const backend = vision.backend;
    onBackend?.(backend, vision.webgpuError);
    const sampleIntervalMs = backend === 'wasm' ? CPU_SAMPLE_INTERVAL_MS : WEBGPU_SAMPLE_INTERVAL_MS;
    input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track || !await track.canDecode()) throw new Error('This browser cannot decode the recorded video.');
    const pts0 = await track.getFirstTimestamp();
    const sink = new VideoSampleSink(track, { hardwareAcceleration: 'prefer-software' });
    const result: FrameObservation[] = [];
    const raw = new OffscreenCanvas(1, 1);
    const display = new OffscreenCanvas(1, 1);
    const frameCanvas = new OffscreenCanvas(1, 1);
    let canvasFrameFallback = false;
    let observedFrame = 0;
    let nextSampledAt = Number.NaN;

    // Decode only the requested solve window. Samples outside it must not pay
    // for model inference (a phone recording can contain a long inspection).
    for await (const sample of sink.samples(pts0 + Math.max(0, startMs) / 1000)) {
      const tMs = Math.max(0, (sample.timestamp - pts0) * 1000);
      if (tMs < startMs - 0.5) { sample.close(); continue; }
      if (tMs > stopMs + 0.5) { sample.close(); break; }
      // Frame timestamps quantize to the source frame grid (e.g. 33.3 ms), so
      // schedule against the previous target instead of accumulating a full
      // interval after each actually sampled frame.
      if (!Number.isNaN(nextSampledAt) && tMs + 2 < nextSampledAt) { sample.close(); continue; }
      if (Number.isNaN(nextSampledAt)) nextSampledAt = tMs + sampleIntervalMs;
      else {
        const scheduled = nextSampledAt + sampleIntervalMs;
        nextSampledAt = scheduled < tMs ? tMs + sampleIntervalMs : scheduled;
      }
      const frameIndex = observedFrame++;
      let image: { width: number; height: number; data: Uint8ClampedArray };
      try {
        const { width, height } = sample.visibleRect;
        if (width < 16 || height < 16 || width * height > 3840 * 2160) throw new Error('Unsupported decoded video size.');
        const videoFrame = sample.toVideoFrame();
        const upright = !sample.rotation && !sample.flip && width === sample.displayWidth && height === sample.displayHeight;
        const needsDownscale = upright && Math.max(width, height) > MAX_FRAME_SIDE;
        let bytes!: Uint8ClampedArray<ArrayBuffer>;
        let imageWidth = width;
        let imageHeight = height;
        try {
          if (!canvasFrameFallback && !needsDownscale) {
            try {
              bytes = new Uint8ClampedArray(width * height * 4);
              await videoFrame.copyTo(bytes, { format: 'RGBA', layout: [{ offset: 0, stride: width * 4 }] });
            } catch (error) {
              canvasFrameFallback = true;
              console.info('Browser reconstruction: VideoFrame.copyTo RGBA unavailable; painting decoded frames to a canvas instead.', error);
            }
          }
          if (canvasFrameFallback || needsDownscale) {
            const scale = upright ? Math.min(1, MAX_FRAME_SIDE / Math.max(width, height)) : 1;
            imageWidth = Math.max(1, Math.round(width * scale));
            imageHeight = Math.max(1, Math.round(height * scale));
            if (frameCanvas.width !== imageWidth || frameCanvas.height !== imageHeight) {
              frameCanvas.width = imageWidth; frameCanvas.height = imageHeight;
            }
            const frameContext = frameCanvas.getContext('2d', { willReadFrequently: true })!;
            frameContext.drawImage(videoFrame, 0, 0, imageWidth, imageHeight);
            bytes = frameContext.getImageData(0, 0, imageWidth, imageHeight).data;
          }
          image = { width: imageWidth, height: imageHeight, data: bytes };
        } finally { videoFrame.close(); }
        if (upright) {
          // Keep the exact VideoFrame RGBA bytes for deterministic model resampling.
        } else {
          if (raw.width !== width || raw.height !== height) { raw.width = width; raw.height = height; }
          raw.getContext('2d', { willReadFrequently: true })!.putImageData(new ImageData(bytes, width, height), 0, 0);
          if (display.width !== sample.displayWidth || display.height !== sample.displayHeight) {
            display.width = sample.displayWidth; display.height = sample.displayHeight;
          }
          const ctx = display.getContext('2d', { willReadFrequently: true })!;
          ctx.resetTransform(); ctx.clearRect(0, 0, display.width, display.height);
          ctx.translate(display.width / 2, display.height / 2);
          if (sample.flip) ctx.scale(-1, 1);
          ctx.rotate(sample.rotation * Math.PI / 180);
          ctx.drawImage(raw, -sample.squarePixelWidth / 2, -sample.squarePixelHeight / 2, sample.squarePixelWidth, sample.squarePixelHeight);
          image = { width: display.width, height: display.height, data: ctx.getImageData(0, 0, display.width, display.height).data };
        }
      } finally { sample.close(); }

      // Keep one frame in the worker while decoding and extracting the next on
      // the main thread. The worker queues frames in order, so this overlaps
      // canvas/WebCodecs work with GPU inference without reordering tracking.
      const previous = pending;
      pending = { promise: vision.processFrame(image, frameIndex, tMs), tMs };
      if (previous) {
        const observation = await previous.promise;
        if (previous.tMs >= startMs && previous.tMs <= stopMs) {
          result.push(observation);
          videoProgress(Math.min(1, Math.max(0, (previous.tMs - startMs) / (stopMs - startMs))));
        }
      }
    }
    if (pending) {
      const last = pending;
      pending = undefined;
      const observation = await last.promise;
      if (last.tMs >= startMs && last.tMs <= stopMs) {
        result.push(observation);
        videoProgress(1);
      }
    }
    if (!result.length) throw new Error('No decodable frames in the solve window.');
    return result;
  } finally {
    vision?.close();
    input?.dispose();
    await pending?.promise.catch(() => undefined);
  }
}
