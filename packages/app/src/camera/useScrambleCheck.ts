/**
 * Live scramble check: while `enabled` (camera on, a 3x3 scramble shown, timer idle or inspecting), frames go
 * to the local vision server as fast as it takes them (about 8 a second) and its readings are added up by
 * @cube/decoder's scramble check. A new scramble starts over. The preview uses finalized poses so
 * sticker evidence can keep the live orientation tied to the correct faces as the cube turns.
 */
import { useEffect, useRef, useState } from 'react';
import type { FrameObservation } from '@cube/contracts';
import { addScrambleFrame, checkScramble, startScrambleCheck, type ScrambleCheckResult } from '@cube/decoder';
import { applyMoves, parseAlg } from '@cube/engine';
import { frameGrabber } from './visionClient.js';
import { liveCubePose, SOLVED_CUBE, type LivePose } from './camera-pose-track.js';
import { createBrowserLiveObserver } from './browser-live-observe.js';

import type { CubeBox, LiveCubeBox } from './framing.js';

export type VisionStatus = 'off' | 'connecting' | 'running' | 'no-server';

export interface ScrambleCheckView {
  status: VisionStatus;
  result: ScrambleCheckResult | null;
  /** A layer was seen turning in the last moments: the cube is still being scrambled, so no verdict yet. */
  scrambling?: boolean;
  /** The cube's latest pose in the camera (tMs on the loop's own clock), for the preview to tilt with. */
  pose?: LivePose;
  box?: LiveCubeBox;
  note?: string;
}

/** How long after the last turn seen the cube counts as still being scrambled. */
const SCRAMBLING_MS = 1500;
const turning = (o: FrameObservation) => Boolean(o.midTurn) || (o.motion ?? []).some((c) => c.confidence > 0.5);

/** Shortest gap between frames: the server answers when its fitter has the frame's pose, which paces the loop. */
const INTERVAL_MS = 50;


/**
 * The next live pose. Ignore duplicate or out-of-order observations.
 */
export function nextLivePose(pose: LivePose | undefined, o: FrameObservation, reference: string): LivePose | undefined {
  if (pose && o.tMs <= pose.tMs) return pose;
  return liveCubePose(o, reference, pose) ?? pose;
}

export function useScrambleCheck(stream: MediaStream | null, scramble: string | null, enabled: boolean, track = false): ScrambleCheckView {
  const [view, setView] = useState<ScrambleCheckView>({ status: 'off', result: null });
  const attempt = useRef(0);
  const latest = useRef({ scramble, enabled });
  latest.current = { scramble, enabled };
  const active = enabled || track;

  useEffect(() => {
    if (!active || !stream) {
      setView({ status: 'off', result: null });
      return;
    }
    let stopped = false;
    const run = ++attempt.current;
    const grabber = frameGrabber(stream);
    let observer: Awaited<ReturnType<typeof createBrowserLiveObserver>> | undefined;
    setView({ status: 'connecting', result: null });
    void (async () => {
      let activeScramble = latest.current.scramble;
      let state = latest.current.enabled && activeScramble ? startScrambleCheck(activeScramble) : null;
      let reference = SOLVED_CUBE;
      try { if (activeScramble) reference = applyMoves(SOLVED_CUBE, parseAlg(activeScramble)); } catch { /* not a 3x3 scramble: poses stay unmatched */ }
      let pose: LivePose | undefined;
      const t0 = performance.now();
      let box: LiveCubeBox | undefined;
      let lastTurn = -Infinity;
      while (!stopped && run === attempt.current) {
        const started = performance.now();
        try {
          const nextScramble = latest.current.scramble;
          const shouldCheck = latest.current.enabled && Boolean(nextScramble);
          if (nextScramble !== activeScramble || shouldCheck !== Boolean(state)) {
            activeScramble = nextScramble;
            state = shouldCheck && activeScramble ? startScrambleCheck(activeScramble) : null;
            reference = SOLVED_CUBE;
            try { if (activeScramble) reference = applyMoves(SOLVED_CUBE, parseAlg(activeScramble)); } catch { /* not a 3x3 scramble: poses stay unmatched */ }
            pose = undefined;
            lastTurn = -Infinity;
          }
          if (!observer) {
            observer = await createBrowserLiveObserver((name, fraction, attempt, source) => {
              if (!stopped) setView((v) => ({ ...v, note: source === 'cache'
                ? `Loading verified ${name}…`
                : `Downloading ${name} (${attempt}/3) ${Math.round(fraction * 100)}%` }));
            });
            if (stopped) { await observer.close(); return; }
          }
          const jpeg = await grabber.grab();
          if (jpeg) {
            const bitmap = await createImageBitmap(jpeg);
            try {
              const o = await observer.observe(bitmap, performance.now() - t0);
              const found = (o as FrameObservation & { cubeBox?: CubeBox }).cubeBox;
              if (found) box = { ...found, seenAt: t0 + o.tMs };
              if (activeScramble) pose = nextLivePose(pose, o, reference);
              if (state && activeScramble) {
                // The finalized pose and centre readings are for the same frame.
                // While the cube is being turned it is not in the scramble's state yet: what was seen so far
                // is out of date, so start the evidence over.
                if (turning(o)) { lastTurn = performance.now(); state = startScrambleCheck(activeScramble); }
                else state = addScrambleFrame(state, o);
              }
            } finally {
              bitmap.close();
            }

            const scrambling = performance.now() - lastTurn < SCRAMBLING_MS;
            if (!stopped) setView({ status: 'running', result: state ? checkScramble(state) : null, scrambling, pose, box });
          }
        } catch (error) {
          if (!stopped) setView((v) => ({ ...v, status: 'no-server', note: error instanceof Error ? error.message : String(error) }));
          return;
        }
        await new Promise((r) => setTimeout(r, Math.max(0, INTERVAL_MS - (performance.now() - started))));
      }
    })();
    return () => {
      stopped = true;
      grabber.stop();
      void observer?.close();
    };
  }, [active, stream]);

  return view;
}
