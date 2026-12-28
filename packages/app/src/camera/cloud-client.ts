import type { Penalty } from '@cube/timer';
import type { CloudVisionSettings } from '../data/settings.js';

export interface CloudCostEstimate {
  activeCpuUsd: number;
  activeGpuUsd: number;
  activeTotalUsd: number;
  withScaledownTailUsd: number;
  tailWindowS: number;
  cpuSeconds: number;
  gpuSeconds: number;
  note?: string;
}

export interface CloudTimings {
  uploadMb?: number;
  uploadReadMs?: number;
  modelLoadMs: number;
  decodeMs: number;
  inferenceMs: number;
  gpuWallMs?: number;
  solveMs: number;
  cfopMs: number;
  totalMs: number;
  framesDecoded: number;
  framesSampled: number;
  providers: string[];
}

export interface CloudReport {
  states: string[];
  moves: { move: string; startMs: number; endMs: number }[];
  phases: { label: string; caseName?: string | null; durationMs: number; moveCount: number; algorithm: string }[];
  penalty?: string | null;
  totalMs: number;
}

export interface CloudReconstructResponse {
  ok: boolean;
  solved: boolean;
  standardMode?: boolean;
  reason?: string;
  fittedFrames?: number;
  totalFrames?: number;
  decodedMoves?: number;
  score?: number;
  log?: string[];
  report?: CloudReport | null;
  cfop?: unknown;
  timings?: CloudTimings;
  cost?: CloudCostEstimate;
}

/** Accepts https:// URLs or loopback http:// (for local testing), trimming trailing slashes. */
export function normaliseCloudEndpoint(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function activeCloudConfig(cloud: CloudVisionSettings | undefined): { endpoint: string; token?: string } | null {
  if (!cloud?.enabled) return null;
  const endpoint = normaliseCloudEndpoint(cloud.endpoint);
  if (!endpoint) return null;
  const token = cloud.token?.trim();
  return token ? { endpoint, token } : { endpoint };
}

function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function checkCloudHealth(endpoint: string, token?: string): Promise<{ ok: boolean; gpu?: string; authRequired?: boolean; error?: string }> {
  const base = normaliseCloudEndpoint(endpoint);
  if (!base) return { ok: false, error: 'Use an https:// URL (or http://localhost for local testing).' };
  try {
    const res = await fetch(`${base}/health`, { headers: authHeaders(token), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { ok: false, error: `Server returned HTTP ${res.status}.` };
    const data = (await res.json()) as { ok?: boolean; gpu?: string; authRequired?: boolean };
    return { ok: Boolean(data.ok), gpu: data.gpu, authRequired: data.authRequired };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function reconstructOnCloud(params: {
  endpoint: string;
  token?: string;
  video?: Blob;
  framesPack?: Blob;
  scramble: string;
  startMs: number;
  stopMs: number;
  topFace?: string;
  frontFace?: string;
  sampleFps?: number;
  twoLook?: boolean;
  onPhase?: (phase: 'uploading' | 'processing', uploadFraction: number) => void;
}): Promise<CloudReconstructResponse> {
  const base = normaliseCloudEndpoint(params.endpoint);
  if (!base) throw new Error('Invalid cloud GPU endpoint URL.');
  if (!params.framesPack && !params.video) throw new Error('Missing video or framesPack payload.');
  const form = new FormData();
  if (params.framesPack) {
    form.append('framesPack', params.framesPack, 'frames.bin');
  } else if (params.video) {
    const ext = params.video.type.includes('mp4') ? 'mp4' : 'webm';
    form.append('video', params.video, `solve.${ext}`);
  }
  form.append('scramble', params.scramble);
  form.append('startMs', String(params.startMs));
  form.append('stopMs', String(params.stopMs));
  form.append('topFace', params.topFace ?? 'D');
  form.append('frontFace', params.frontFace ?? 'B');
  form.append('sampleFps', String(params.sampleFps ?? 20));
  form.append('analyzeCfop', 'true');
  form.append('twoLook', params.twoLook ? 'true' : 'false');

  return new Promise<CloudReconstructResponse>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${base}/v1/reconstruct`);
    xhr.timeout = 180_000;
    if (params.token) xhr.setRequestHeader('Authorization', `Bearer ${params.token}`);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        const fraction = Math.min(1, event.loaded / event.total);
        params.onPhase?.(fraction >= 1 ? 'processing' : 'uploading', fraction);
      }
    };
    xhr.upload.onload = () => params.onPhase?.('processing', 1);
    xhr.onerror = () => reject(new Error('Network error uploading to cloud GPU.'));
    xhr.ontimeout = () => reject(new Error('Cloud GPU request timed out after 180 s.'));
    xhr.onload = () => {
      let body: CloudReconstructResponse & { detail?: string; error?: string } | null = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* handled below */ }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(body?.detail ?? body?.error ?? `Cloud GPU returned HTTP ${xhr.status}.`));
        return;
      }
      if (!body) {
        reject(new Error('Cloud GPU returned an invalid response.'));
        return;
      }
      resolve(body);
    };
    params.onPhase?.('uploading', 0);
    xhr.send(form);
  });
}

export function normaliseCloudPenalty(raw: string | null | undefined): Penalty | null {
  return raw === 'OK' || raw === '+2' || raw === 'DNF' ? raw : null;
}

export async function analyzeCfopOnCloud(params: {
  endpoint: string;
  token?: string;
  state: string;
  moves: string;
  cross: string;
  twoLook: boolean;
  signal?: AbortSignal;
}): Promise<unknown> {
  const base = normaliseCloudEndpoint(params.endpoint);
  if (!base) throw new Error('Invalid cloud GPU endpoint URL.');
  const res = await fetch(`${base}/v1/cfop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(params.token) },
    body: JSON.stringify({
      state: params.state,
      moves: params.moves,
      cross: params.cross,
      twoLook: params.twoLook,
    }),
    signal: params.signal,
  });
  const reply = (await res.json()) as { detail?: string; error?: string };
  if (!res.ok) throw new Error(reply.detail ?? reply.error ?? `Cloud CFOP returned HTTP ${res.status}.`);
  return reply;
}
