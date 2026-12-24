/** The live camera card: preview, camera choice, recording light, on/off. */
import { useEffect, useRef, type RefObject } from 'react';
import { Select } from '../components/Select.js';
import type { Camera } from './useCamera.js';
import { ScrambleCheck } from './ScrambleCheck.js';
import type { ScrambleCheckView } from './useScrambleCheck.js';
import type { ReconstructStatus } from './useVideoReconstruct.js';
import { frameCube, nextFollowBox, overlayCube, type LiveCubeBox } from './framing.js';
import type { usePhoneCamera } from './usePhoneCamera.js';

interface Props {
  camera: Camera;
  active: boolean;
  recording: boolean;
  deviceId: string | null;
  /** Why the camera is not used right now (e.g. a cube input mode), if it is not. */
  blockedReason: string | null;
  onActive: (on: boolean) => void;
  onDevice: (id: string | null) => void;
  calibration?: { ready: boolean; open: () => void };
  check?: ScrambleCheckView | null;
  followStatus?: ScrambleCheckView | null;
  reconstruct?: ReconstructStatus | null;
  followCube?: boolean;
  box?: LiveCubeBox;
  phone: ReturnType<typeof usePhoneCamera>;
  canSwitchSource: boolean;
  videoRef?: RefObject<HTMLVideoElement | null>;
}

function reconstructLine(s: ReconstructStatus): string | null {
  const more = (q: number) => (q ? ` (${q} more waiting)` : '');
  switch (s.stage) {
    case 'idle': return null;
    case 'reading': return `Reconstructing last solve: reading video${s.fraction ? ` ${Math.round(100 * s.fraction)}%` : '…'}${more(s.queued)}`;
    case 'downloading': return `Reconstructing last solve: downloading ${s.modelName} (${s.attempt}/3)${s.fraction ? ` ${Math.round(100 * s.fraction)}%` : '…'}${more(s.queued)}`;
    case 'loading-models': return `Reconstructing last solve: loading verified ${s.modelName}…${more(s.queued)}`;
    case 'decoding': return `Reconstructing last solve: working out the moves…${more(s.queued)}`;
    case 'done': {
      const took = s.durationMs === undefined ? '' : ` in ${(s.durationMs / 1000).toFixed(1)}s`;
      return s.solved ? `Reconstructed: ${s.moves} moves${took}. Open the solve to see them.` : `Reconstructed ${s.moves} moves${took}, but they don't end solved: check the solve.`;
    }
    case 'failed': return `Couldn't reconstruct: ${s.reason}${s.durationMs === undefined ? '' : ` (${(s.durationMs / 1000).toFixed(1)}s)`}`;
  }
}

export function CameraPanel({ camera, active, recording, deviceId, blockedReason, onActive, onDevice, check, followStatus, reconstruct, calibration, followCube, box, phone, canSwitchSource, videoRef }: Props) {
  const reconLine = reconstruct ? reconstructLine(reconstruct) : null;
  const pairing = phone.pairing;
  const usingPhone = pairing.state !== 'idle' && pairing.state !== 'error';
  const ownVideo = useRef<HTMLVideoElement>(null);
  const video = videoRef ?? ownVideo;
  const overlay = useRef<HTMLDivElement>(null);
  const heldBox = useRef<LiveCubeBox>(undefined);
  useEffect(() => {
    heldBox.current = undefined;
    if (video.current) video.current.srcObject = camera.stream;
  }, [camera.stream]);
  useEffect(() => {
    const el = video.current;
    const area = el?.parentElement;
    if (!el || !area) return;
    heldBox.current = followCube ? nextFollowBox(heldBox.current, box, performance.now()) : undefined;
    const update = () => {
      const crop = frameCube(heldBox.current, el.videoWidth, el.videoHeight, area.clientWidth, area.clientHeight);
      el.style.transform = `translate(${crop.x}px, ${crop.y}px) scale(${-crop.zoom}, ${crop.zoom})`;
      const bounds = overlayCube(followCube ? heldBox.current : undefined, el.videoWidth, el.videoHeight, area.clientWidth, area.clientHeight);
      if (overlay.current) {
        overlay.current.hidden = !bounds;
        if (bounds) Object.assign(overlay.current.style, {
          left: `${bounds.left}px`, top: `${bounds.top}px`, width: `${bounds.width}px`, height: `${bounds.height}px`,
        });
      }
    };
    update();

    const resize = new ResizeObserver(update);
    resize.observe(area);
    el.addEventListener('loadedmetadata', update);
    return () => { resize.disconnect(); el.removeEventListener('loadedmetadata', update); };
  }, [box, followCube, camera.stream]);

  return (
    <div className="camera-panel">
      {camera.stream ? (
        <div className="camera-viewport"><video ref={video} className="camera-live" autoPlay muted playsInline aria-label="Camera preview" /><div ref={overlay} className="camera-follow-overlay" aria-hidden="true" hidden /></div>
      ) : (
        <div className="camera-off">
          <h2>Camera reconstruction</h2>
          <p className="muted">
            {blockedReason ?? (usingPhone ? (pairing.state === 'connecting' ? 'Connecting to the phone camera…' : 'Waiting for phone pairing…')
              : pairing.state === 'error' ? 'No camera is active.' : camera.error ?? (active ? 'Starting camera…' : 'Film and reconstruct 3×3 solves on this device.'))}
          </p>
          {!active && !blockedReason && (
            <button type="button" onClick={() => onActive(true)}>
              Turn camera on
            </button>
          )}
          {active && !blockedReason && camera.error && (
            <button type="button" onClick={camera.retry}>
              Try again
            </button>
          )}
        </div>
      )}
      {pairing.state === 'error' && <p className="camera-pairing" role="status">{pairing.error}</p>}
      {check && camera.stream && <ScrambleCheck view={check} calibration={recording ? undefined : calibration} />}
      {!check && followCube && followStatus?.status === 'no-server' && <p className="camera-recon bad" role="status">Cube following unavailable: {followStatus.note || 'Check WebGPU support and retry.'}</p>}
      {reconLine && (
        <p className={`camera-recon${reconstruct?.stage === 'failed' ? ' bad' : ''}`} role="status" aria-live="polite">
          {reconLine}
        </p>
      )}
      <div className="camera-bar">
        <span className={recording ? 'rec on' : 'rec'} aria-live="polite">
          {recording ? 'REC' : camera.stream ? (usingPhone ? 'Phone camera ready' : 'Ready') : ''}
        </span>
        {camera.stream && !camera.stream.getAudioTracks().some((track) => track.readyState === 'live') && <small className="muted">No microphone</small>}
        {active && !blockedReason && canSwitchSource && <button type="button" className="ghost" disabled={recording}
          onClick={pairing.state === 'idle' ? phone.start : phone.stop}>{pairing.state === 'idle' ? 'Use phone camera'
            : usingPhone && pairing.state !== 'ready' ? 'Cancel pairing' : 'Use laptop camera'}</button>}
        {active && !blockedReason && pairing.state === 'error' && <button type="button" className="ghost" disabled={!canSwitchSource || recording}
          onClick={phone.start}>Retry phone pairing</button>}
        {camera.devices.length > 1 && (
          <Select
            className="select-fill"
            label="Camera"
            value={deviceId ?? ''}
            options={[
              { value: '', label: 'Default camera' },
              ...camera.devices.map((d, i) => ({ value: d.deviceId, label: d.label || `Camera ${i + 1}` })),
            ]}
            onChange={(v) => onDevice(v || null)}
          />
        )}
        {!check && calibration && camera.stream && !recording && <button type="button" className="ghost" onClick={calibration.open}>
          {calibration.ready ? 'Recalibrate POV' : 'Calibrate POV'}
        </button>}
        {active && !blockedReason && (
          <button type="button" className="ghost" onClick={() => onActive(false)}>
            Turn off
          </button>
        )}
      </div>
    </div>
  );
}
