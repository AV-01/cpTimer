import { ALL_FORMATS, BlobSource, VideoSampleSink, Input } from 'mediabunny';
import type { FrameObservation } from '@cube/contracts';
import { createVisionWorker, type VisionBackend, type VisionWorkerHandle } from './browser-vision-client.js';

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
  onBackend?: (backend: VisionBackend, webgpuError?: string) => void,
): Promise<FrameObservation[]> {
  if (![startMs, stopMs].every(Number.isFinite) || startMs < 0 || stopMs <= startMs) throw new Error('Invalid solve video time range.');
  let input: Input | undefined;
  let vision: VisionWorkerHandle | undefined;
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
    let lastSampledAt = -Infinity;

    // Decode only the requested solve window. Samples outside it must not pay
    // for model inference (a phone recording can contain a long inspection).
    for await (const sample of sink.samples(pts0 + Math.max(0, startMs) / 1000)) {
      const tMs = Math.max(0, (sample.timestamp - pts0) * 1000);
      if (tMs < startMs - 0.5) { sample.close(); continue; }
      if (tMs > stopMs + 0.5) { sample.close(); break; }
      if (tMs - lastSampledAt < sampleIntervalMs) { sample.close(); continue; }
      lastSampledAt = tMs;
      const frameIndex = observedFrame++;
      let image: { width: number; height: number; data: Uint8ClampedArray };
      try {
        const { width, height } = sample.visibleRect;
        if (width < 16 || height < 16 || width * height > 3840 * 2160) throw new Error('Unsupported decoded video size.');
        const videoFrame = sample.toVideoFrame();
        let bytes!: Uint8ClampedArray<ArrayBuffer>;
        try {
          if (!canvasFrameFallback) {
            try {
              bytes = new Uint8ClampedArray(width * height * 4);
              await videoFrame.copyTo(bytes, { format: 'RGBA', layout: [{ offset: 0, stride: width * 4 }] });
            } catch (error) {
              canvasFrameFallback = true;
              console.info('Browser reconstruction: VideoFrame.copyTo RGBA unavailable; painting decoded frames to a canvas instead.', error);
            }
          }
          if (canvasFrameFallback) {
            if (frameCanvas.width !== width || frameCanvas.height !== height) {
              frameCanvas.width = width; frameCanvas.height = height;
            }
            const frameContext = frameCanvas.getContext('2d', { willReadFrequently: true })!;
            frameContext.drawImage(videoFrame, 0, 0, width, height);
            bytes = frameContext.getImageData(0, 0, width, height).data;
          }
          image = { width, height, data: bytes };
        } finally { videoFrame.close(); }
        if (!sample.rotation && !sample.flip && width === sample.displayWidth && height === sample.displayHeight) {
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

      const observation = await vision.processFrame(image, frameIndex, tMs);
      if (tMs >= startMs && tMs <= stopMs) {
        result.push(observation);
        videoProgress(Math.min(1, Math.max(0, (tMs - startMs) / (stopMs - startMs))));
      }
    }
    if (!result.length) throw new Error('No decodable frames in the solve window.');
    return result;
  } finally {
    vision?.close();
    input?.dispose();
  }
}
