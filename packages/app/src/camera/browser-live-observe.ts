import type { FrameObservation } from '@cube/contracts';
import { createVisionWorker } from './browser-vision-client.js';

/** Live camera frames use the same pinned browser models, detector and temporal pose fitter as reconstruction. */
export async function createBrowserLiveObserver(
  progress: (name: string, fraction: number, attempt: number, source: 'network' | 'cache') => void = () => {},
): Promise<{ observe: (frame: ImageBitmap, tMs: number) => Promise<FrameObservation>; close: () => Promise<void> }> {
  const vision = await createVisionWorker({ mode: 'live', progress });
  const raw = new OffscreenCanvas(1, 1);
  let frameIndex = 0;
  let closed = false;
  return {
    async observe(source, tMs) {
      if (closed) throw new Error('Browser camera vision has stopped.');
      const width = source.width;
      const height = source.height;
      if (width < 16 || height < 16) throw new Error('The camera has not produced a usable frame yet.');
      if (raw.width !== width || raw.height !== height) { raw.width = width; raw.height = height; }
      const context = raw.getContext('2d', { willReadFrequently: true })!;
      context.drawImage(source, 0, 0, width, height);
      const image = { width, height, data: context.getImageData(0, 0, width, height).data };
      return vision.processFrame(image, frameIndex++, tMs);
    },
    async close() {
      if (closed) return;
      closed = true;
      vision.close();
    },
  };
}
