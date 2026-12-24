import type { FrameObservation } from '@cube/contracts';

export type VisionBackend = 'webgpu' | 'wasm';
export type VisionModelProgress = (modelName: string, fraction: number, attempt: number, source: 'network' | 'cache') => void;

export interface VisionWorkerHandle {
  backend: VisionBackend;
  webgpuError?: string;
  processFrame(image: { width: number; height: number; data: Uint8ClampedArray }, frameIndex: number, tMs: number): Promise<FrameObservation>;
  close(): void;
}

type WorkerReply =
  | { type: 'progress'; modelName: string; fraction: number; attempt: number; source: 'network' | 'cache' }
  | { type: 'log'; message: string }
  | { type: 'ready'; id: number; backend: VisionBackend; webgpuError?: string }
  | { type: 'observation'; id: number; observation: FrameObservation }
  | { type: 'released'; id: number }
  | { type: 'error'; id: number; message: string };

/** Owns one dedicated worker; a reconstruction or camera session gets a fresh engine. */
export async function createVisionWorker(options: {
  mode: 'video' | 'live';
  progress?: VisionModelProgress;
}): Promise<VisionWorkerHandle> {
  const worker = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' });
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();

  const failAll = (error: Error) => {
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  };
  worker.onmessage = (event: MessageEvent<WorkerReply>) => {
    const reply = event.data;
    if (reply.type === 'progress') {
      options.progress?.(reply.modelName, reply.fraction, reply.attempt, reply.source);
      return;
    }
    if (reply.type === 'log') {
      console.info(reply.message);
      return;
    }
    const item = pending.get(reply.id);
    if (!item) return;
    pending.delete(reply.id);
    if (reply.type === 'error') item.reject(new Error(reply.message));
    else item.resolve(reply as never);
  };
  worker.onerror = (event) => {
    failAll(new Error(event.message || 'Browser camera vision worker crashed.'));
  };
  worker.onmessageerror = () => {
    failAll(new Error('Browser camera vision worker returned an unreadable message.'));
  };

  const request = <T extends { id: number }>(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: never) => void, reject });
      try { worker.postMessage({ ...message, id }, transfer); }
      catch (error) { pending.delete(id); reject(error instanceof Error ? error : new Error(String(error))); }
    });
  };

  try {
    const ready = await request<{ id: number; type: 'ready'; backend: VisionBackend; webgpuError?: string }>({
      type: 'init', mode: options.mode,
    });
    return {
      backend: ready.backend,
      ...(ready.webgpuError ? { webgpuError: ready.webgpuError } : {}),
      async processFrame(image, frameIndex, tMs) {
        const view = new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength);
        const buffer = view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
          ? view.buffer as ArrayBuffer
          : view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
        const reply = await request<{ id: number; type: 'observation'; observation: FrameObservation }>({
          type: 'frame', image: { width: image.width, height: image.height, buffer }, frameIndex, tMs,
        }, [buffer]);
        return reply.observation;
      },
      close() {
        failAll(new Error('Browser camera vision was closed.'));
        worker.terminate();
      },
    };
  } catch (error) {
    worker.terminate();
    throw error;
  }
}
