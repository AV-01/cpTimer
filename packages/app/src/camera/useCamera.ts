/**
 * The camera stream and the solve recorder.
 *
 * useCamera opens the chosen camera while `enabled` and closes it otherwise
 * (so the camera light is only on when the feature is in use).
 * useSolveRecorder records the stream with MediaRecorder: the timer tells it
 * when to start, discard or finish, and a finished clip is saved with its
 * solve and the timer markers.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { FinishedSolve } from '@cube/timer';
import { db } from '../data/db.js';
import { markersFor, pickMimeType, TAIL_MS } from './recording.js';

export interface Camera {
  stream: MediaStream | null;
  error: string | null;
  devices: MediaDeviceInfo[];
  /** Try to open the camera again (after closing the app that held it). */
  retry: () => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A plain sentence for a getUserMedia failure. */
export function cameraErrorMessage(e: unknown): string {
  const name = e instanceof DOMException ? e.name : '';
  switch (name) {
    case 'NotAllowedError':
      return 'Camera permission was refused. Allow it in the address bar, then try again.';
    case 'NotFoundError':
      return 'No camera found.';
    case 'OverconstrainedError':
      return 'The chosen camera is not connected. Pick another camera.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera is in use by another app (OBS, a video call or another tab). Close it there, then try again.';
    default:
      return `Camera unavailable: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** A missing or denied microphone must not take away the camera. */
export async function openCameraWithAudio(video: MediaTrackConstraints): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: true, video });
  } catch {
    return navigator.mediaDevices.getUserMedia({ audio: false, video });
  }
}

async function open(deviceId: string | null): Promise<MediaStream> {
  const video: MediaTrackConstraints = {
    ...(deviceId && { deviceId: { exact: deviceId } }),
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 60 },
  };
  try {
    return await openCameraWithAudio(video);
  } catch (e) {
    // A camera just released (React dev double-mount, a tab closing) can take a moment to free up.
    if (!(e instanceof DOMException && (e.name === 'NotReadableError' || e.name === 'AbortError'))) throw e;
    await sleep(500);
    return openCameraWithAudio(video);
  }
}

export function useCamera(enabled: boolean, deviceId: string | null): Camera {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('This browser cannot use a camera here (it needs HTTPS or localhost).');
      return;
    }
    let cancelled = false;
    let opened: MediaStream | null = null;
    // Labels are only available once permission is granted; list cameras either way,
    // so a busy one can be swapped for another.
    const listDevices = async () => {
      const all = await navigator.mediaDevices.enumerateDevices();
      if (!cancelled) setDevices(all.filter((d) => d.kind === 'videoinput'));
    };
    setError(null);
    open(deviceId)
      .then((s) => {
        if (cancelled) return s.getTracks().forEach((t) => t.stop());
        opened = s;
        setStream(s);
        return listDevices();
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(cameraErrorMessage(e));
        void listDevices();
      });
    return () => {
      cancelled = true;
      opened?.getTracks().forEach((t) => t.stop());
      setStream(null);
    };
  }, [enabled, deviceId, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { stream: enabled ? stream : null, error: enabled ? error : null, devices, retry };
}

interface Take {
  recorder: MediaRecorder;
  chunks: Blob[];
  /** performance.now() when the recorder actually started. */
  startMs: number;
  stopSource?: () => void;
}

/**
 * iOS can report portrait camera tracks as landscape and omit or invert the
 * recorded rotation matrix, so the file plays stretched. Record the already
 * oriented preview instead: the canvas is exactly what the user sees.
 */
function canvasCapture(stream: MediaStream, video: HTMLVideoElement | null): { stream: MediaStream; videoOnly: MediaStream; stop: () => void } | null {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const context = canvas.getContext('2d', { alpha: false });
  if (!context || typeof canvas.captureStream !== 'function') return null;
  try {
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const videoStream = canvas.captureStream(30);
    const videoOnly = new MediaStream(videoStream.getVideoTracks());
    const recordStream = new MediaStream([...videoStream.getVideoTracks(), ...stream.getAudioTracks()]);
    let stopped = false;
    let last = 0;
    let frame = 0;
    const draw = (now: number) => {
      if (stopped) return;
      if (now - last >= 1000 / 30 - 2) {
        last = now;
        if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
          try { context.drawImage(video, 0, 0, canvas.width, canvas.height); } catch { /* camera ended */ }
        }
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return {
      stream: recordStream,
      videoOnly,
      stop: () => {
        stopped = true;
        cancelAnimationFrame(frame);
        for (const track of videoStream.getTracks()) track.stop();
      },
    };
  } catch {
    return null;
  }
}

export interface SolveRecorder {
  recording: boolean;
  isRecording: () => boolean;
  start: () => void;
  discard: () => void;
  /** Keeps recording for TAIL_MS, then saves the clip for this solve. Resolves true once it is saved. */
  finish: (solveId: string, finished: FinishedSolve) => Promise<boolean>;
}

export function useSolveRecorder(stream: MediaStream | null, video?: RefObject<HTMLVideoElement | null>): SolveRecorder {
  const take = useRef<Take | null>(null);
  const [recording, setRecording] = useState(false);

  const discard = useCallback(() => {
    const t = take.current;
    take.current = null;
    if (t) {
      if (t.recorder.state !== 'inactive') {
        t.recorder.onstop = null;
        t.recorder.stop();
      }
      t.stopSource?.();
    }
    setRecording(false);
  }, []);

  const start = useCallback(() => {
    if (!stream || take.current || typeof MediaRecorder === 'undefined') return;
    const captured = canvasCapture(stream, video?.current ?? null);
    const source = captured?.stream ?? stream;
    const mime = pickMimeType((m) => MediaRecorder.isTypeSupported(m), source.getAudioTracks().length > 0);
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(source, { ...(mime && { mimeType: mime }), videoBitsPerSecond: 5_000_000 });
    } catch {
      if (!captured) return;
      // Some Safari versions reject mixed canvas+audio streams; keep the upright canvas video without audio.
      try {
        const videoMime = pickMimeType((m) => MediaRecorder.isTypeSupported(m), false);
        recorder = new MediaRecorder(captured.videoOnly, { ...(videoMime && { mimeType: videoMime }), videoBitsPerSecond: 5_000_000 });
      } catch {
        captured.stop();
        recorder = new MediaRecorder(stream, { videoBitsPerSecond: 5_000_000 });
      }
      const t: Take = { recorder, chunks: [], startMs: performance.now(), stopSource: captured.stop };
      recorder.ondataavailable = (e) => e.data.size && t.chunks.push(e.data);
      recorder.onstart = () => (t.startMs = performance.now());
      recorder.start(250);
      take.current = t;
      setRecording(true);
      return;
    }
    const t: Take = { recorder, chunks: [], startMs: performance.now(), stopSource: captured?.stop };
    recorder.ondataavailable = (e) => e.data.size && t.chunks.push(e.data);
    recorder.onstart = () => (t.startMs = performance.now());
    recorder.start(250);
    take.current = t;
    setRecording(true);
  }, [stream, video]);

  const finish = useCallback((solveId: string, finished: FinishedSolve) => {
    const t = take.current;
    if (!t) return Promise.resolve(false);
    take.current = null;
    const markers = markersFor(t.startMs, finished);
    return new Promise<boolean>((resolve) => {
      window.setTimeout(() => {
        t.recorder.onstop = () => {
          t.stopSource?.();
          const mime = t.recorder.mimeType || t.chunks[0]?.type || 'video/webm';
          db.videos.put({ solveId, blob: new Blob(t.chunks, { type: mime }), mime, markers, createdAt: Date.now() }).then(() => resolve(true), () => resolve(false));
          setRecording(false);
        };
        if (t.recorder.state !== 'inactive') t.recorder.stop();
        else { t.stopSource?.(); resolve(false); }
      }, TAIL_MS);
    });
  }, []);

  // A camera switched off mid-attempt: drop the take.
  useEffect(() => {
    if (!stream) discard();
  }, [stream, discard]);

  const isRecording = useCallback(() => take.current !== null, []);
  return useMemo(() => ({ recording, isRecording, start, discard, finish }), [recording, isRecording, start, discard, finish]);
}
