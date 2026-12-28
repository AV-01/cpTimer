import { ALL_FORMATS, BlobSource, Input, VideoSampleSink } from 'mediabunny';

const SAMPLE_FPS = 20;
const SAMPLE_INTERVAL_MS = 1000 / SAMPLE_FPS;
const MAX_FRAME_SIDE = 720;
const JPEG_QUALITY = 0.82;
const MAX_PACK_FRAMES = 1800;

export interface PackedFrame {
  tMs: number;
  bytes: Uint8Array;
}

export interface CloudFramesPack {
  blob: Blob;
  frameCount: number;
  bytes: number;
}

/**
 * Encodes upright JPEG frames into the compact binary format expected by Modal's `framesPack` field:
 *   <u32 count>, then count * (<f64 tMs>, <u32 length>, <length bytes of JPEG>)
 */
export function encodeFramesPack(frames: readonly PackedFrame[]): Blob {
  let total = 4;
  for (const f of frames) total += 12 + f.bytes.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, frames.length, true);
  let offset = 4;
  for (const f of frames) {
    view.setFloat64(offset, f.tMs, true);
    view.setUint32(offset + 8, f.bytes.byteLength, true);
    offset += 12;
    out.set(f.bytes, offset);
    offset += f.bytes.byteLength;
  }
  return new Blob([out], { type: 'application/octet-stream' });
}

async function canvasToJpegBytes(canvas: OffscreenCanvas | HTMLCanvasElement): Promise<Uint8Array> {
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
    return new Uint8Array(await blob.arrayBuffer());
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  const blob = await new Promise<Blob>((resolve, reject) => {
    htmlCanvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Canvas JPEG encoding failed.'))),
      'image/jpeg',
      JPEG_QUALITY,
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

function makeCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

/**
 * Extracts only the solve window from a recorded video blob, applies rotation/flip so frames
 * are upright, downscales the long side to <=720 px, and packs them as JPEGs for fast upload.
 */
export async function extractCloudFramesPack(
  blob: Blob,
  startMs: number,
  stopMs: number,
  onProgress?: (fraction: number) => void,
): Promise<CloudFramesPack> {
  if (![startMs, stopMs].every(Number.isFinite) || startMs < 0 || stopMs <= startMs) {
    throw new Error('Invalid solve video time range.');
  }
  const spanMs = Math.max(1, stopMs - startMs);
  let input: Input | undefined;
  try {
    input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) {
      throw new Error('Browser cannot decode this video format.');
    }
    const pts0 = await track.getFirstTimestamp();
    const sink = new VideoSampleSink(track, { hardwareAcceleration: 'prefer-software' });

    const outCanvas = makeCanvas(1, 1);
    const rawCanvas = makeCanvas(1, 1);
    const frames: PackedFrame[] = [];
    let nextSampledAt = Number.NaN;

    for await (const sample of sink.samples(pts0 + Math.max(0, startMs) / 1000)) {
      const tMs = Math.max(0, (sample.timestamp - pts0) * 1000);
      if (tMs < startMs - 0.5) { sample.close(); continue; }
      if (tMs > stopMs + 0.5) { sample.close(); break; }
      if (!Number.isNaN(nextSampledAt) && tMs + 2 < nextSampledAt) { sample.close(); continue; }
      if (Number.isNaN(nextSampledAt)) nextSampledAt = tMs + SAMPLE_INTERVAL_MS;
      else {
        const scheduled = nextSampledAt + SAMPLE_INTERVAL_MS;
        nextSampledAt = scheduled < tMs ? tMs + SAMPLE_INTERVAL_MS : scheduled;
      }
      if (frames.length >= MAX_PACK_FRAMES) { sample.close(); break; }

      try {
        const { width, height } = sample.visibleRect;
        if (width < 16 || height < 16 || width * height > 3840 * 2160) {
          throw new Error('Unsupported decoded video size.');
        }
        const upright = !sample.rotation && !sample.flip && width === sample.displayWidth && height === sample.displayHeight;
        const targetW = upright ? width : sample.displayWidth;
        const targetH = upright ? height : sample.displayHeight;
        const scale = Math.min(1, MAX_FRAME_SIDE / Math.max(targetW, targetH));
        const outW = Math.max(1, Math.round(targetW * scale));
        const outH = Math.max(1, Math.round(targetH * scale));
        if (outCanvas.width !== outW || outCanvas.height !== outH) {
          outCanvas.width = outW;
          outCanvas.height = outH;
        }
        const outCtx = outCanvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
        const vf = sample.toVideoFrame();
        try {
          if (upright) {
            outCtx.setTransform(1, 0, 0, 1, 0, 0);
            outCtx.clearRect(0, 0, outW, outH);
            outCtx.drawImage(vf, 0, 0, outW, outH);
          } else {
            if (rawCanvas.width !== width || rawCanvas.height !== height) {
              rawCanvas.width = width;
              rawCanvas.height = height;
            }
            const rawCtx = rawCanvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
            rawCtx.setTransform(1, 0, 0, 1, 0, 0);
            rawCtx.drawImage(vf, 0, 0, width, height);
            outCtx.setTransform(1, 0, 0, 1, 0, 0);
            outCtx.clearRect(0, 0, outW, outH);
            outCtx.translate(outW / 2, outH / 2);
            if (sample.flip) outCtx.scale(-1, 1);
            outCtx.rotate((sample.rotation * Math.PI) / 180);
            outCtx.drawImage(
              rawCanvas as CanvasImageSource,
              (-sample.squarePixelWidth * scale) / 2,
              (-sample.squarePixelHeight * scale) / 2,
              sample.squarePixelWidth * scale,
              sample.squarePixelHeight * scale,
            );
          }
        } finally {
          vf.close();
        }
        const bytes = await canvasToJpegBytes(outCanvas);
        frames.push({ tMs, bytes });
        onProgress?.(Math.min(1, Math.max(0, (tMs - startMs) / spanMs)));
      } finally {
        sample.close();
      }
    }

    if (!frames.length) throw new Error('No decodable frames in the solve window.');
    onProgress?.(1);
    const packed = encodeFramesPack(frames);
    return { blob: packed, frameCount: frames.length, bytes: packed.size };
  } finally {
    input?.dispose();
  }
}
