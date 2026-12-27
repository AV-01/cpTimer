import type { Penalty } from '@cube/timer';
import type { CloudVisionSettings } from '../data/settings.js';

export interface CloudTimings {
  modelLoadMs: number;
  decodeMs: number;
  inferenceMs: number;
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
  report?: CloudReport | null;
  cfop?: unknown;
  timings?: CloudTimings;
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
  video: Blob;
  scramble: string;
  startMs: number;
  stopMs: number;
  topFace?: string;
  frontFace?: string;
  sampleFps?: number;
  twoLook?: boolean;
}): Promise<CloudReconstructResponse> {
  const base = normaliseCloudEndpoint(params.endpoint);
  if (!base) throw new Error('Invalid cloud GPU endpoint URL.');
  const ext = params.video.type.includes('mp4') ? 'mp4' : 'webm';
  const form = new FormData();
  form.append('video', params.video, `solve.${ext}`);
  form.append('scramble', params.scramble);
  form.append('startMs', String(params.startMs));
  form.append('stopMs', String(params.stopMs));
  form.append('topFace', params.topFace ?? 'D');
  form.append('frontFace', params.frontFace ?? 'B');
  form.append('sampleFps', String(params.sampleFps ?? 20));
  form.append('analyzeCfop', 'true');
  form.append('twoLook', params.twoLook ? 'true' : 'false');

  const res = await fetch(`${base}/v1/reconstruct`, {
    method: 'POST',
    headers: authHeaders(params.token),
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    let detail = `Cloud GPU returned HTTP ${res.status}.`;
    try {
      const errBody = (await res.json()) as { detail?: string; error?: string };
      detail = errBody.detail ?? errBody.error ?? detail;
    } catch { /* ignore body parse failure */ }
    throw new Error(detail);
  }
  return (await res.json()) as CloudReconstructResponse;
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
