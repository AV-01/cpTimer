/**
 * Reconstructs filmed solves locally in the browser: pinned public model checkpoints are downloaded directly at
 * reconstruction time, video frames are fitted on-device, and the observations are decoded in a worker.
 * Solve footage never leaves this browser.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FrameObservation, TimedMove } from '@cube/contracts';
import { parseAlg } from '@cube/engine';
import type { Penalty } from '@cube/timer';
import { db, loadSettings } from '../data/db.js';
import type { OrientationColour } from '../data/settings.js';
import { activeCloudConfig, normaliseCloudPenalty, reconstructOnCloud, type CloudCostEstimate } from './cloud-client.js';
import { extractCloudFramesPack } from './cloud-frames.js';
import type { DecodeReply, DecodeRequest } from './decode.worker.js';
import { FINISH_GRACE_MS, finishPenaltyPatch } from './finish-penalty.js';
import { cameraBoxTrack } from '../share/follow.js';
import { summarizeObservations, writeVisionJournal, type ReconstructionDiagnostics } from './reconstruction-journal.js';

/** Colour to the fixed face it is the centre of (U white, F green, R red, D yellow, L orange, B blue). */
const FACE_OF: Record<OrientationColour, string> = { white: 'U', yellow: 'D', green: 'F', blue: 'B', red: 'R', orange: 'L' };

export type ReconstructBackend = 'webgpu' | 'wasm' | 'cloud';

export type ReconstructStatus =
  | { stage: 'idle' }
  | { stage: 'reading'; solveId: string; fraction: number; queued: number; backend?: ReconstructBackend; backendError?: string; cloudStep?: 'preparing' | 'uploading' | 'analyzing' | 'finishing' }
  | { stage: 'downloading'; solveId: string; modelName: string; fraction: number; attempt: number; queued: number }
  | { stage: 'loading-models'; solveId: string; modelName: string; fraction: number; queued: number }
  | { stage: 'decoding'; solveId: string; queued: number; backend?: ReconstructBackend; backendError?: string; thorough?: boolean }
  | { stage: 'done'; solveId: string; moves: number; solved: boolean; finishPenalty: Penalty | null; durationMs?: number; readMs?: number; decodeMs?: number; backend?: ReconstructBackend; backendError?: string; cost?: CloudCostEstimate; fittedFrames?: number; totalFrames?: number }
  | { stage: 'failed'; solveId: string; reason: string; durationMs?: number; readMs?: number; decodeMs?: number; diagnosticsSaved?: boolean; cost?: CloudCostEstimate; fittedFrames?: number; totalFrames?: number };

interface Job { solveId: string; scramble: string }

/** Reconstructions not finished yet, kept across page reloads in this browser. */
const SAVED_KEY = 'cube-timer:reconstruct-queue:v2';
function loadSaved(): Job[] {
  try { const v = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]') as unknown; return Array.isArray(v) ? (v as Job[]) : []; } catch { return []; }
}
function save(jobs: Job[]): void {
  try { localStorage.setItem(SAVED_KEY, JSON.stringify(jobs)); } catch { /* storage unavailable: a reload starts over */ }
}

/** A decoded move is seen once the turn has finished: give it a short duration ending there. */
const TURN_MS = 80;

function decodeInWorker(req: DecodeRequest): Promise<DecodeReply> {
  return new Promise((resolve) => {
    const w = new Worker(new URL('./decode.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<DecodeReply>) => { resolve(e.data); w.terminate(); };
    w.onerror = (e) => { resolve({ ok: false, error: e.message || 'decoder crashed' }); w.terminate(); };
    w.postMessage(req);
  });
}

export interface VideoReconstruct {
  status: ReconstructStatus;
  /** Solves waiting their turn (not the one being worked on). */
  queued: readonly string[];
  enqueue: (solveId: string, scramble: string) => void;
  report: (solveId: string, reason: string) => void;
}

export function useVideoReconstruct(): VideoReconstruct {
  const [status, setStatus] = useState<ReconstructStatus>({ stage: 'idle' });
  const [queued, setQueued] = useState<readonly string[]>([]);
  const queue = useRef<Job[]>([]);
  const current = useRef<Job | null>(null);
  const persist = useCallback(() => {
    save([...(current.current ? [current.current] : []), ...queue.current]);
    setQueued(queue.current.map((j) => j.solveId));
  }, []);
  const busy = useRef(false);
  const alive = useRef(true);
  // Set on every mount: React's Strict Mode unmounts and remounts once in development.
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const pump = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    while (queue.current.length && alive.current) {
      const job = queue.current.shift()!;
      current.current = job;
      persist();
      const queued = queue.current.length;
      const startedAt = performance.now();
      let backend: ReconstructBackend | undefined;
      let backendError: string | undefined;
      let readMs: number | undefined;
      let decodeMs: number | undefined;
      let diagnostics: ReconstructionDiagnostics | undefined;
      let cloudCost: CloudCostEstimate | undefined;
      let cloudFitted: number | undefined;
      let cloudTotal: number | undefined;
      try {
        const video = await db.videos.get(job.solveId);
        if (!video) throw new Error('no video saved for this solve');
        const { startMs, stopMs } = video.markers;
        const loadedSettings = await loadSettings();
        const cloud = activeCloudConfig(loadedSettings.cloudVision);
        if (cloud) {
          backend = 'cloud';
          setStatus({ stage: 'reading', solveId: job.solveId, fraction: 0, queued, backend: 'cloud', cloudStep: 'preparing' });
          const orient = loadedSettings.solvingOrientation;
          const topFace = orient ? FACE_OF[orient.top] : 'D';
          const frontFace = orient ? FACE_OF[orient.front] : 'B';
          let lastCloudTick = 0;
          let overall = 0;
          const setCloudProgress = (cloudStep: 'preparing' | 'uploading' | 'analyzing' | 'finishing', value: number) => {
            if (!alive.current) return;
            overall = Math.max(overall, Math.min(1, Math.max(0, value)));
            setStatus({ stage: 'reading', solveId: job.solveId, fraction: overall, queued, backend: 'cloud', cloudStep });
          };
          const prepStartedAt = performance.now();
          let framesPack: Blob | undefined;
          let packedFrames: number | undefined;
          try {
            const packed = await extractCloudFramesPack(
              video.blob,
              Math.max(0, startMs - 350),
              Math.min(video.markers.durationMs, stopMs + FINISH_GRACE_MS),
              (fraction) => {
                const now = Date.now();
                if (now - lastCloudTick >= 120 || fraction >= 1) {
                  lastCloudTick = now;
                  setCloudProgress('preparing', 0.25 * fraction);
                }
              },
            );
            framesPack = packed.blob;
            packedFrames = packed.frameCount;
          } catch (err) {
            console.warn('Cloud GPU client trim/downscale failed; falling back to raw video upload.', err);
          }
          const prepMs = Math.round(performance.now() - prepStartedAt);
          setCloudProgress('uploading', Math.max(overall, 0.25));
          lastCloudTick = 0;
          // Estimated 15 s analyzing ticker with random jitter steps from 55% -> 96%,
          // freezing gently near 96% if the server runs longer, and zipping to 100% on return.
          let analyzeTimer: ReturnType<typeof setTimeout> | undefined;
          let analyzeStartAt = 0;
          const stopAnalyzeTicker = () => {
            if (analyzeTimer !== undefined) {
              clearTimeout(analyzeTimer);
              analyzeTimer = undefined;
            }
          };
          const startAnalyzeTicker = () => {
            if (analyzeTimer !== undefined || !alive.current) return;
            analyzeStartAt = Date.now();
            setCloudProgress('analyzing', Math.max(overall, 0.55));
            const tick = () => {
              if (!alive.current) return;
              const elapsedS = (Date.now() - analyzeStartAt) / 1000;
              // Decelerating ease curve over 15 s with small random jitter.
              const t = Math.min(1, elapsedS / 15);
              const eased = 1 - Math.pow(1 - t, 2.2);
              const target = 0.55 + 0.41 * eased;
              const jitter = (Math.random() - 0.15) * 0.025;
              const next = Math.min(0.96, Math.max(overall, target + jitter));
              setCloudProgress('analyzing', next);
              if (elapsedS < 15.5 || overall < 0.955) {
                analyzeTimer = setTimeout(tick, 240 + Math.random() * 420);
              }
            };
            analyzeTimer = setTimeout(tick, 260 + Math.random() * 260);
          };
          let cloudRes: Awaited<ReturnType<typeof reconstructOnCloud>>;
          try {
            cloudRes = await reconstructOnCloud({
              endpoint: cloud.endpoint,
              token: cloud.token,
              ...(framesPack ? { framesPack } : { video: video.blob }),
              scramble: job.scramble,
              startMs,
              stopMs,
              topFace,
              frontFace,
              onPhase: (phase, uploadFraction) => {
                if (!alive.current) return;
                const now = Date.now();
                if (phase === 'processing') {
                  startAnalyzeTicker();
                } else if (now - lastCloudTick >= 120 || uploadFraction >= 1) {
                  lastCloudTick = now;
                  setCloudProgress('uploading', 0.25 + 0.30 * uploadFraction);
                }
              },
            });
          } finally {
            stopAnalyzeTicker();
          }
          // Zip the single bar smoothly to 100% before transitioning to done/failed.
          if (alive.current) {
            setCloudProgress('finishing', 1);
            await new Promise((resolve) => setTimeout(resolve, 180));
          }
          readMs = cloudRes.timings ? Math.round(cloudRes.timings.decodeMs + cloudRes.timings.inferenceMs) : undefined;
          decodeMs = cloudRes.timings ? Math.round(cloudRes.timings.solveMs) : undefined;
          cloudCost = cloudRes.cost;
          cloudFitted = cloudRes.fittedFrames;
          cloudTotal = cloudRes.totalFrames;
          if (cloudRes.cost || cloudRes.timings) {
            console.info('Cloud GPU reconstruction:', {
              mode: framesPack ? 'framesPack' : 'video',
              prepMs,
              packedFrames,
              uploadMb: framesPack ? Number((framesPack.size / (1024 * 1024)).toFixed(2)) : Number((video.blob.size / (1024 * 1024)).toFixed(2)),
              rawVideoMb: Number((video.blob.size / (1024 * 1024)).toFixed(2)),
              solved: cloudRes.solved,
              reason: cloudRes.reason,
              fittedFrames: cloudRes.fittedFrames,
              totalFrames: cloudRes.totalFrames,
              decodedMoves: cloudRes.decodedMoves,
              score: cloudRes.score,
              log: cloudRes.log,
              timings: cloudRes.timings,
              cost: cloudRes.cost,
            });
          }
          if (!cloudRes.ok || !cloudRes.solved || !cloudRes.report) {
            throw new Error(cloudRes.reason || 'Cloud GPU could not reconstruct a solved cube.');
          }
          const moves: TimedMove[] = cloudRes.report.moves.flatMap((entry) => {
            const parsed = parseAlg(entry.move)[0];
            if (!parsed) return [];
            const isRot = ['x', 'y', 'z'].includes(parsed.family);
            const relStart = Math.round(entry.startMs - startMs);
            const relEnd = Math.round(entry.endMs - startMs);
            if (isRot) {
              const t = entry.startMs < startMs ? -1 : Math.max(0, relStart);
              return [{ move: parsed, startMs: t, endMs: t, confidence: 0.9 }];
            }
            const end = Math.max(0, relEnd);
            return [{ move: parsed, startMs: Math.max(0, Math.min(end, relStart >= 0 ? relStart : end - TURN_MS)), endMs: end, confidence: 0.9 }];
          });
          const rawPenalty = normaliseCloudPenalty(cloudRes.report.penalty);
          const finishPenalty = await db.transaction('rw', db.solves, async () => {
            const row = await db.solves.get(job.solveId);
            if (!row) return null;
            const patch = finishPenaltyPatch(row, rawPenalty);
            await db.solves.update(job.solveId, { reconstruction: { source: 'video', moves }, ...patch });
            return patch.videoPenalty?.applied ?? null;
          });
          const durationMs = Math.round(performance.now() - startedAt);
          setStatus({
            stage: 'done',
            solveId: job.solveId,
            moves: moves.length,
            solved: true,
            finishPenalty,
            durationMs,
            ...(readMs !== undefined ? { readMs } : {}),
            ...(decodeMs !== undefined ? { decodeMs } : {}),
            backend: 'cloud',
            ...(cloudCost ? { cost: cloudCost } : {}),
            ...(cloudFitted !== undefined ? { fittedFrames: cloudFitted } : {}),
            ...(cloudTotal !== undefined ? { totalFrames: cloudTotal } : {}),
          });
          current.current = null;
          persist();
          continue;
        }
        setStatus({ stage: 'reading', solveId: job.solveId, fraction: 0, queued });
        writeVisionJournal({ stage: 'start', solveId: job.solveId });
        const { observeBrowserVideo } = await import('./browser-model-observe.js');
        let lastModelName = '';
        let lastModelPercent = -100;
        let lastModelSource = '';
        let lastProgressJournalAt = 0;
        const onModelProgress = (modelName: string, fraction: number, attempt: number, source: 'network' | 'cache') => {
          if (!alive.current) return;
          const percent = Math.round(fraction * 100);
          if (modelName !== lastModelName || source !== lastModelSource || percent >= lastModelPercent + 10 || percent === 100) {
            lastModelName = modelName; lastModelSource = source; lastModelPercent = percent;
            writeVisionJournal({ stage: 'model', solveId: job.solveId, modelName, fraction: percent, attempt, source });
          }
          setStatus(source === 'network'
            ? { stage: 'downloading', solveId: job.solveId, modelName, fraction, attempt, queued }
            : { stage: 'loading-models', solveId: job.solveId, modelName, fraction, queued });
        };
        const setBackend = (value: 'webgpu' | 'wasm', error?: string) => {
          backend = value;
          backendError = error;
          writeVisionJournal({ stage: 'backend', solveId: job.solveId, backend: value, ...(error ? { webgpuError: error } : {}) });
          setStatus((s) => s.stage === 'reading' || s.stage === 'decoding' ? { ...s, backend: value, ...(error ? { backendError: error } : {}) } : s);
        };
        const onProgress = (fraction: number) => {
          if (!alive.current) return;
          const now = Date.now();
          if (now - lastProgressJournalAt >= 1000 || fraction >= 1) {
            lastProgressJournalAt = now;
            writeVisionJournal({ stage: 'reading', solveId: job.solveId, fraction: Math.round(fraction * 100), ...(backend ? { backend } : {}), ...(backendError ? { webgpuError: backendError } : {}) });
          }
          setStatus({ stage: 'reading', solveId: job.solveId, fraction, queued, ...(backend ? { backend } : {}), ...(backendError ? { backendError } : {}) });
        };
        const readStartedAt = performance.now();
        const observations = await observeBrowserVideo(
          video.blob,
          Math.max(0, startMs - 350),
          Math.min(video.markers.durationMs, stopMs + FINISH_GRACE_MS),
          onModelProgress,
          onProgress,
          setBackend,
        );
        readMs = Math.round(performance.now() - readStartedAt);
        diagnostics = { observations: summarizeObservations(observations), decodeAttempts: [] };
        console.info('Browser reconstruction: fitted frames', observations.filter((o) => o.cubeFound).length, 'of', observations.length);
        writeVisionJournal({ stage: 'decoding', solveId: job.solveId, ...(backend ? { backend } : {}), ...(backendError ? { webgpuError: backendError } : {}), diagnostics });
        setStatus({ stage: 'decoding', solveId: job.solveId, queued, ...(backend ? { backend } : {}), ...(backendError ? { backendError } : {}) });
        // The solver's own last-layer algorithms (from the alg sheet) are tried before the reference ones.
        const ownAlgs = (await db.algSheet.toArray()).map((e) => e.alg?.trim() ?? '').filter(Boolean);
        const { cuberPov, povTransform } = (await db.solves.get(job.solveId)) ?? {};
        const orient = (await loadSettings()).solvingOrientation;
        const orientation = orient && { top: FACE_OF[orient.top], front: FACE_OF[orient.front] };
        const decodeStartedAt = performance.now();
        let reply = await decodeInWorker({ observations, scramble: job.scramble, startMs, stopMs, ownAlgs, orientation, preset: 'fast', cuberPov, povTransform: povTransform ?? undefined });
        if (reply.ok) diagnostics.decodeAttempts.push(reply.diagnostics);
        else diagnostics.error = reply.error;
        decodeMs = Math.round(performance.now() - decodeStartedAt);
        if (reply.ok && !reply.solved) {
          // The fast pass is tuned for clean phone footage. A miss is retried with the
          // slower standard decoder, which estimates colour confusion and fits whole
          // last-layer algorithms instead of trusting every hidden sticker.
          setStatus({ stage: 'decoding', solveId: job.solveId, queued, thorough: true, ...(backend ? { backend } : {}), ...(backendError ? { backendError } : {}) });
          writeVisionJournal({ stage: 'decoding', solveId: job.solveId, ...(backend ? { backend } : {}), ...(backendError ? { webgpuError: backendError } : {}), diagnostics });
          const thorough = await decodeInWorker({ observations, scramble: job.scramble, startMs, stopMs, ownAlgs, orientation, preset: 'standard', cuberPov, povTransform: povTransform ?? undefined });
          if (thorough.ok) diagnostics.decodeAttempts.push(thorough.diagnostics);
          else diagnostics.error = thorough.error;
          decodeMs = Math.round(performance.now() - decodeStartedAt);
          if (thorough.ok && thorough.solved) reply = thorough;
        }
        if (!reply.ok) throw new Error(reply.error);
        if (!reply.solved) throw new Error('The reconstruction did not replay to a solved cube. No result was saved.');
        const confidence = reply.solved ? 0.9 : 0.6;
        const moves: TimedMove[] = reply.moves.map((m) => {
          // Inspection rotations end before the start (that is what marks them as inspection); others are instant.
          if (m.rotation) { const t = m.tMs < startMs ? -1 : Math.round(m.tMs - startMs); return { move: m.move, startMs: t, endMs: t, confidence }; }
          const end = Math.max(0, Math.round(m.tMs - startMs));
          return { move: m.move, startMs: Math.max(0, end - TURN_MS), endMs: end, confidence };
        });
        const finishPenalty = await db.transaction('rw', db.solves, async () => {
          const row = await db.solves.get(job.solveId);
          if (!row) return null;
          const patch = finishPenaltyPatch(row, reply.finish);
          await db.solves.update(job.solveId, { reconstruction: { source: 'video', moves }, cameraPoses: reply.cameraPoses, cameraTrack: cameraBoxTrack(observations), ...patch });
          return patch.videoPenalty?.applied ?? null;
        });
        const durationMs = Math.round(performance.now() - startedAt);
        writeVisionJournal({ stage: 'done', solveId: job.solveId, moves: moves.length, durationMs, readMs, decodeMs, ...(backend ? { backend } : {}), ...(backendError ? { webgpuError: backendError } : {}), diagnostics });
        setStatus({ stage: 'done', solveId: job.solveId, moves: moves.length, solved: reply.solved, finishPenalty, durationMs, ...(readMs !== undefined ? { readMs } : {}), ...(decodeMs !== undefined ? { decodeMs } : {}), ...(backend ? { backend } : {}), ...(backendError ? { backendError } : {}) });
      } catch (err) {
        console.error('reconstruct', job.solveId, err);
        const reason = err instanceof Error ? err.message : String(err);
        const durationMs = Math.round(performance.now() - startedAt);
        writeVisionJournal({ stage: 'failed', solveId: job.solveId, reason, durationMs, ...(readMs !== undefined ? { readMs } : {}), ...(decodeMs !== undefined ? { decodeMs } : {}), ...(backend ? { backend } : {}), ...(backendError ? { webgpuError: backendError } : {}), ...(diagnostics ? { diagnostics } : {}) });
        setStatus({
          stage: 'failed',
          solveId: job.solveId,
          reason,
          durationMs,
          ...(readMs !== undefined ? { readMs } : {}),
          ...(decodeMs !== undefined ? { decodeMs } : {}),
          ...(diagnostics ? { diagnosticsSaved: true } : {}),
          ...(cloudCost ? { cost: cloudCost } : {}),
          ...(cloudFitted !== undefined ? { fittedFrames: cloudFitted } : {}),
          ...(cloudTotal !== undefined ? { totalFrames: cloudTotal } : {}),
        });
      }
      current.current = null;
      persist();
    }
    busy.current = false;
  }, [persist]);

  // After a reload, carry on with what was unfinished (once, though Strict Mode mounts twice).
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    const saved = loadSaved();
    if (!saved.length) return;
    queue.current.push(...saved.filter((j) => !queue.current.some((q) => q.solveId === j.solveId)));
    persist();
    void pump();
  }, [persist, pump]);

  const enqueue = useCallback((solveId: string, scramble: string) => {
    if (current.current?.solveId === solveId || queue.current.some((j) => j.solveId === solveId)) return;
    queue.current.push({ solveId, scramble });
    persist();
    void pump();
  }, [persist, pump]);

  const report = useCallback((solveId: string, reason: string) => {
    console.warn('reconstruct skipped', solveId, reason);
    setStatus({ stage: 'failed', solveId, reason });
  }, []);

  return { status, queued, enqueue, report };
}

const backendTag = (s: { backend?: ReconstructBackend; backendError?: string }, verbose = false) => {
  if (s.backend === 'cloud') return ' (Cloud GPU)';
  if (s.backend === 'webgpu') return ' (WebGPU)';
  if (s.backend === 'wasm') return s.backendError && verbose ? ` (CPU WASM — WebGPU failed: ${s.backendError})` : ' (CPU WASM)';
  return '';
};

const elapsedText = (ms: number | undefined, readMs?: number, decodeMs?: number) => {
  if (ms === undefined) return '';
  const breakdown = readMs !== undefined || decodeMs !== undefined
    ? `; read ${((readMs ?? 0) / 1000).toFixed(1)}s, solve ${((decodeMs ?? 0) / 1000).toFixed(1)}s`
    : '';
  return ` (${(ms / 1000).toFixed(1)}s${breakdown})`;
};

const costText = (c?: CloudCostEstimate, fitted?: number, total?: number) => {
  const parts: string[] = [];
  if (fitted !== undefined && total !== undefined) parts.push(`${fitted}/${total} fitted`);
  if (c) parts.push(`est. ~$${c.activeTotalUsd.toFixed(4)} active (up to ~$${c.withScaledownTailUsd.toFixed(4)} w/ ${c.tailWindowS}s idle tail)`);
  return parts.length ? ` · ${parts.join(' · ')}` : '';
};

/** Short text on how this solve's reconstruction is going or went. */
export function reconstructNote(s: ReconstructStatus): string | null {
  switch (s.stage) {
    case 'reading': {
      if (s.backend === 'cloud') {
        const pct = Math.round(100 * s.fraction);
        const label = s.cloudStep === 'preparing' ? 'Compressing'
          : s.cloudStep === 'uploading' ? 'Uploading'
          : s.cloudStep === 'finishing' ? 'Finishing'
          : 'Analyzing';
        return `${label}… ${pct}%`;
      }
      return `Reading video${backendTag(s, true)}${s.fraction ? ` ${Math.round(100 * s.fraction)}%` : '…'}`;
    }
    case 'downloading': return `Downloading ${s.modelName} (${s.attempt}/3)…${s.fraction ? ` ${Math.round(100 * s.fraction)}%` : ''}`;
    case 'loading-models': return `Loading verified ${s.modelName}…`;
    case 'decoding': return s.backend === 'cloud'
      ? 'Analyzing on Cloud GPU…'
      : `Working out the moves${s.thorough ? ' (thorough pass)' : ''}…${backendTag(s, true)}`;
    case 'done': {
      const tag = backendTag(s, true) + elapsedText(s.durationMs, s.readMs, s.decodeMs) + costText(s.cost, s.fittedFrames, s.totalFrames);
      return s.finishPenalty
        ? `Done: ${s.moves} moves${tag}. ${s.finishPenalty} from the camera finish check.`
        : s.solved ? `Done: ${s.moves} moves${tag}.` : `Done: ${s.moves} moves${tag}, but they don't end solved.`;
    }
    case 'failed': return `Couldn't reconstruct: ${s.reason}${elapsedText(s.durationMs, s.readMs, s.decodeMs)}${costText(s.cost, s.fittedFrames, s.totalFrames)}${s.diagnosticsSaved ? ' Diagnostics are saved in Settings → Vision → Test WebGPU.' : ''}`;
    default: return null;
  }
}

/**
 * How far a solve's reconstruction has got, 0..1, or null when it isn't being reconstructed. Model downloads
 * take the first 20%, reading the video the next 65%, and working out the moves the rest.
 */
export function reconstructProgress(r: Pick<VideoReconstruct, 'status' | 'queued'>, solveId: string): number | null {
  const s = r.status;
  if (s.stage === 'downloading' && s.solveId === solveId) {
    return s.modelName.includes('bbox') ? 0.1 * s.fraction : 0.1 + 0.1 * s.fraction;
  }
  if (s.stage === 'loading-models' && s.solveId === solveId) {
    return s.modelName.includes('bbox') ? 0.1 : 0.2;
  }
  if (s.stage === 'reading' && s.solveId === solveId) {
    return s.backend === 'cloud' ? s.fraction : 0.2 + 0.65 * s.fraction;
  }
  if (s.stage === 'decoding' && s.solveId === solveId) return 0.9;
  return r.queued.includes(solveId) ? 0 : null;
}
