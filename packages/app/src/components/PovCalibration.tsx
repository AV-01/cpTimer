import { useEffect, useRef, useState } from 'react';
import { applyMoves, parseAlg } from '@cube/engine';
import { calibrationReference, cameraToCuber, SOLVED_CUBE } from '../camera/camera-pose-track.js';
import { observeBrowserVideo } from '../camera/browser-model-observe.js';
import { effectiveCameraId } from '../camera/camera-identity.js';
import { pickMimeType } from '../camera/recording.js';
import { CubeView } from '../cube3d/CubeView.js';
import { dragPose, gripOf, rollPose, viewPose, type Orientation } from '../cube3d/pov.js';
import type { Settings } from '../data/settings.js';

const DEFAULT = viewPose({ yaw: 0, pitch: -30 });
const NO_MOVES = [] as const;

function capture(stream: MediaStream, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const mimeType = pickMimeType((mime) => MediaRecorder.isTypeSupported(mime));
    const recorder = new MediaRecorder(new MediaStream(stream.getVideoTracks()), mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    const stop = () => { if (recorder.state !== 'inactive') recorder.stop(); };
    recorder.ondataavailable = ({data}) => { if (data.size) chunks.push(data); };
    recorder.start();
    const timer = window.setTimeout(stop, 900);
    const clean = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); };
    recorder.onerror = () => { clean(); reject(new Error('Could not record the camera.')); };
    recorder.onstop = () => {
      clean();
      if (signal.aborted) reject(new DOMException('Aborted', 'AbortError'));
      else if (!chunks.length) reject(new Error('The camera returned no video.'));
      else resolve(new Blob(chunks, { type: recorder.mimeType }));
    };
    signal.addEventListener('abort', stop, { once: true });
  });
}

export function PovCalibration({ liveStream: stream, cameraId, cameraError, scramble, settings, onSave, onCancel }: {
  liveStream: MediaStream | null;
  cameraId?: string;
  cameraError?: string | null;
  scramble: string;
  settings: Settings;
  onSave: (cal: NonNullable<Settings['povCalibration']>) => void;
  onCancel: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const pending = useRef<AbortController>(null);
  const [stage, setStage] = useState<'ready' | 'capture' | 'analyse' | 'align'>('ready');
  const [error, setError] = useState('');
  const [reference, setReference] = useState<{ camera: Orientation; deviceId: string }>();
  const [eyes, setEyes] = useState<Orientation>(DEFAULT);
  const [adjust, setAdjust] = useState(false);
  const [clipUrl, setClipUrl] = useState<string>();
  useEffect(() => {
    const el = video.current;
    if (!el || !stream || clipUrl) return;
    el.srcObject = stream;
    void el.play().catch(() => {});
    return () => { el.srcObject = null; };
  }, [stream, clipUrl]);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => () => { if (clipUrl) URL.revokeObjectURL(clipUrl); }, [clipUrl]);

  const record = async () => {
    if (!stream || pending.current) return;
    const deviceId = effectiveCameraId(stream, cameraId);
    if (!deviceId) { setError('The active camera did not provide an input ID. Turn the camera on again and retry calibration.'); return; }
    const abort = new AbortController();
    pending.current = abort;
    setError('');
    setStage('capture');
    try {
      const clip = await capture(stream, abort.signal);
      setStage('analyse');
      const expected = applyMoves(SOLVED_CUBE, parseAlg(scramble));
      const camera = calibrationReference(await observeBrowserVideo(clip, 0, 900, () => {}, () => {}), expected);
      if (!camera) throw new Error('Could not match a steady cube to the checked scramble. Keep it flat and still, with the top and at least one side visible to the camera.');
      if (abort.signal.aborted) return;
      setClipUrl(URL.createObjectURL(clip));
      setReference({ camera, deviceId });
      setEyes(DEFAULT);
      setAdjust(false);
      setStage('align');
    } catch (err) {
      if (!abort.signal.aborted) {
        const detail = err instanceof Error ? err.message : String(err);
        setError(`Browser camera vision could not start: ${detail}. Calibration is optional — cancel and still reconstruct with the default orientation (white up, green toward you).`);
        setStage('ready');
      }
    } finally { pending.current = null; }
  };
  const grip = gripOf(eyes);
  const correct = grip.top === 'U' && grip.front === 'F';
  const sameCamera = Boolean(stream && effectiveCameraId(stream, cameraId) === reference?.deviceId);

  return <section className="pov-setup" aria-label="Calibrate Cuber POV">
    <p>Leave the scramble unchanged. Set the cube <strong>flat on the table, white center up and green center toward you</strong>, with the green face square to your seat. Keep the camera in its normal position, with the top and at least one side visible.</p>
    <div className={`pov-setup-stage${stage !== 'align' ? ' pov-live-stage' : ''}`}>
      <video key={clipUrl ?? 'live'} ref={video} src={clipUrl} muted playsInline aria-label={clipUrl ? 'Calibration recording' : 'Live calibration camera'} />
      {stage === 'align' && <div className="pov-setup-cube" tabIndex={adjust ? 0 : undefined} aria-label={adjust ? 'Rotate the calibration cube with arrow keys or drag' : 'Estimated cuber view'} onKeyDown={(e) => {
        if (!adjust) return;
        const d = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] }[e.key];
        if (d) { e.preventDefault(); setEyes((q) => dragPose(q, d[0]!, d[1]!)); }
      }}><CubeView scramble={scramble} moves={NO_MOVES} timeMs={0} rotation={eyes} onRotate={adjust ? setEyes : undefined} appearance={settings.cube} /></div>}
    </div>
    {stage === 'align' && <>
      <p>This is the estimated view from your side of the table. Save it as is or fine-tune the angle. Recalibrate if you move the camera or change seats.</p>
      <p className="muted">Saving turns on 3D preview, live cube following, and scramble checking.</p>
      <div className="pov-setup-controls">
        <button type="button" className="ghost" aria-expanded={adjust} onClick={() => setAdjust(!adjust)}>{adjust ? 'Hide angle controls' : 'Fine-tune angle'}</button>
        {adjust && <>
          <button type="button" className="ghost" onClick={() => setEyes((q) => rollPose(q, 5))}>Roll left</button>
          <button type="button" className="ghost" onClick={() => setEyes((q) => rollPose(q, -5))}>Roll right</button>
          <button type="button" className="ghost" onClick={() => setEyes(DEFAULT)}>Reset angle</button>
        </>}
      </div>
      {!correct && <p role="status">Turn the virtual cube back to white up, green toward you.</p>}
    </>}
    {stage === 'capture' || stage === 'analyse' ? <p role="status">{stage === 'capture' ? 'Hold still…' : 'Reading the reference cube…'}</p> : null}
    {(error || !stream) && <p role="alert">{error || (cameraError ? `${cameraError} Turn the camera on and retry calibration.` : 'The camera is unavailable. Turn it on before calibrating.')}</p>}
    <div className="pov-setup-controls">
      <button type="button" className="ghost" onClick={onCancel}>Cancel calibration</button>
      {stage === 'ready' && <button type="button" disabled={!stream} onClick={() => void record()}>Capture reference</button>}
      {stage === 'align' && reference && <>
        <button type="button" className="ghost" onClick={() => { setClipUrl(undefined); setStage('ready'); }}>Retake</button>
        <button type="button" disabled={!correct || !sameCamera} onClick={() => onSave({ deviceId: reference.deviceId, transform: cameraToCuber(reference.camera, eyes), savedAt: Date.now() })}>Save calibration</button>
      </>}
    </div>
  </section>;
}
