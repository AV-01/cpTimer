import type { FrameObservation } from '@cube/contracts';

export const LOCAL_VISION_ENABLED = import.meta.env.DEV;

export const VISION_URL = '/api/cptimer-vision';

export interface VisionStatus {
  ok: boolean;
  backend?: string;
  live?: boolean;
  providers?: Record<string, string[]>;
  error?: string;
}

export async function visionStatus(signal?: AbortSignal): Promise<VisionStatus | null> {
  if (!LOCAL_VISION_ENABLED) return null;
  try {
    const r = await fetch(`${VISION_URL}/health`, { signal });
    if (!r.ok || !r.headers.get('content-type')?.includes('application/json')) return null;
    const body = await r.json() as VisionStatus | null;
    if (!body || typeof body.ok !== 'boolean') return null;
    return { ...body, ok: body.ok };
  } catch {
    return null;
  }
}

export async function visionHealthy(signal?: AbortSignal): Promise<boolean> {
  return (await visionStatus(signal))?.ok ?? false;
}

export async function visionReset(): Promise<void> {
  await fetch(`${VISION_URL}/reset`, { method: 'POST' });
}

/** The cube's early pose for a frame (OpenCV rotation vector), sent before its full observation. */
export interface VisionPose { tMs: number; rvec: [number, number, number] }

/**
 * Posts one frame; returns the observations the server has ready (it answers a few frames behind) and the
 * early pose of this frame, if the server took it (it drops frames while its fitter is busy).
 */
export async function visionFrame(jpeg: Blob, tMs: number): Promise<{ observations: FrameObservation[]; poses: VisionPose[] }> {
  const r = await fetch(`${VISION_URL}/frame`, { method: 'POST', body: jpeg, headers: { 'Content-Type': 'image/jpeg', 'X-T-Ms': String(tMs) } });
  if (!r.ok) throw new Error(`vision server: ${r.status}`);
  const body = (await r.json()) as { observations?: FrameObservation[]; poses?: VisionPose[] };
  return { observations: body.observations ?? [], poses: body.poses ?? [] };
}

/** Grabs frames from a stream, scaled so the short side is `short` px, as JPEG. */
export function frameGrabber(stream: MediaStream, short = 720): { grab: () => Promise<Blob | null>; stop: () => void } {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  void video.play().catch(() => {});
  const canvas = document.createElement('canvas');
  return {
    grab: async () => {
      const w = video.videoWidth, h = video.videoHeight;
      if (!w || !h) return null;
      const s = Math.min(1, short / Math.min(w, h));
      canvas.width = Math.round(w * s);
      canvas.height = Math.round(h * s);
      canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    },
    stop: () => {
      video.pause();
      video.srcObject = null;
    },
  };
}

/**
 * Sends a recorded clip for reconstruction; returns the server's job id (see visionClipWait). With
 * startMs/stopMs the server fits only the solve (plus a little either side). The scramble and solve id only
 * label the server's copy.
 */
export async function visionClipStart(
  clip: Blob,
  window: { startMs?: number; stopMs?: number; scramble?: string; solveId?: string; calibration?: boolean },
  signal?: AbortSignal,
): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': clip.type || 'video/webm' };
  if (window.startMs !== undefined) headers['X-Start-Ms'] = String(window.startMs);
  if (window.stopMs !== undefined) headers['X-Stop-Ms'] = String(window.stopMs);
  if (window.scramble) headers['X-Scramble'] = window.scramble;
  if (window.solveId) headers['X-Solve-Id'] = window.solveId;
  const r = await fetch(`${VISION_URL}/${window.calibration ? 'calibration' : 'clip'}`, { method: 'POST', body: clip, headers, signal });
  if (!r.ok) {
    const body = await r.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? `Vision service: ${r.status}`);
  }
  return ((await r.json()) as { id: string }).id;
}

/** The server no longer has the job (it restarted, or keeps only the last few). */
export class ClipJobGone extends Error {}

/**
 * Waits for a clip job's observations (tMs on the clip's own clock). The job runs on the server, so a
 * reloaded page can wait on the same id again. `onProgress` gets how far through the solve the fitting is (0..1).
 */
export async function visionClipWait(id: string, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<FrameObservation[]> {
  for (;;) {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const r = await fetch(`${VISION_URL}/clip/${id}`, { signal });
    if (r.status === 404) throw new ClipJobGone('the vision server no longer has this job');
    const job = (await r.json()) as {
      state: 'running' | 'done' | 'error'; progress?: number; observations?: FrameObservation[]; error?: string;
    };
    if (job.state === 'error') throw new Error(job.error ?? 'vision server: clip failed');
    if (job.state === 'done') return job.observations ?? [];
    onProgress?.(job.progress ?? 0);
    await new Promise((res) => setTimeout(res, 1000));
  }
}
