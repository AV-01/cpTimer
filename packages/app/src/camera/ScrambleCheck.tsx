/** The scramble check's verdict under the camera preview: faces seen, what to show next, what looks wrong. */
import type { ColorLabel } from '@cube/contracts';
import type { ScrambleCheckView } from './useScrambleCheck.js';

const NAME: Record<ColorLabel, string> = { W: 'white', Y: 'yellow', G: 'green', B: 'blue', R: 'red', O: 'orange' };
const SWATCH: Record<ColorLabel, string> = { W: '#f4f4f4', Y: '#ffd500', G: '#009b48', B: '#0046ad', R: '#b71234', O: '#ff5800' };
const POS = ['top-left', 'top', 'top-right', 'left', 'centre', 'right', 'bottom-left', 'bottom', 'bottom-right'];

export function ScrambleCheck({ view, calibration }: {
  view: ScrambleCheckView;
  calibration?: { ready: boolean; open: () => void };
}) {
  if (view.status === 'off') return null;
  if (view.status === 'no-server')
    return (
      <div className="scheck" role="status">
        <p className="scheck-line muted">
          Browser camera vision is unavailable. {view.note || 'Check WebGPU support and reload the page, then retry.'}
        </p>
      </div>
    );
  const r = view.result;
  if (!r || view.status === 'connecting') return <div className="scheck" role="status"><p className="scheck-line muted">{view.note || 'Starting browser camera vision…'}</p></div>;
  if (view.scrambling) return <div className="scheck" role="status" aria-live="polite"><p className="scheck-line muted">Scrambling… show the cube when you're done</p></div>;
  const pct = r.probability === null ? null : Math.round(r.probability * 100);
  const headline =
    r.status === 'ok' ? 'Scramble looks right'
      : r.status === 'wrong' ? 'Scramble looks wrong'
        : r.status === 'unsure' ? 'Some stickers look off: show that face straight on'
          : r.framesUsed === 0 ? 'Hold the cube up to the camera'
            : r.showNext.length ? `Now show: ${r.showNext.map((c) => NAME[c]).join(', ')}` : 'Hold still a moment';
  return (
    <div className={`scheck scheck-${r.status}`} role="status" aria-live="polite">
      <p className="scheck-line">{headline}</p>
      {pct !== null && (
        <div className="scheck-meter" title="How likely the cube is in the scrambled state, from the colours seen so far">
          <span style={{ width: `${pct}%` }} />
          <em>{pct}% sure it's right</em>
        </div>
      )}
      <div className="scheck-faces">
        {r.faces.map((f) => (
          <span key={f.color} className={`scheck-face${f.seen === 9 ? ' done' : ''}${f.matches ? '' : ' bad'}`} title={`${NAME[f.color]} face: ${f.seen}/9 stickers seen${f.matches ? '' : ', some disagree'}`}>
            <i style={{ background: SWATCH[f.color] }} />
            {f.matches ? (f.seen === 9 ? '✓' : `${f.seen}/9`) : '✗'}
          </span>
        ))}
      </div>
      {r.status === 'ok' && calibration && (
        <div className="pov-setup-controls">
          <span className="muted">{calibration.ready ? 'Cuber POV calibrated for this camera' : 'Use this scramble to set up Cuber POV'}</span>
          <button type="button" className="ghost" onClick={calibration.open}>
            {calibration.ready ? 'Recalibrate POV' : 'Calibrate POV'}
          </button>
        </div>
      )}
      {r.status === 'wrong' && r.diagnosis && (
        <p className="scheck-line">
          Likely {r.diagnosis.description}. Fix: <code>{r.diagnosis.fix.split(' ').length <= 6 ? r.diagnosis.fix : `undo back to move ${r.diagnosis.moveIndex}, or rescramble`}</code>
        </p>
      )}
      {(r.status === 'wrong' || r.status === 'unsure') && r.mismatches.length > 0 && (
        <p className="scheck-line muted">
          {r.mismatches.slice(0, 3).map((m) => `${NAME[m.faceColor]} face ${POS[m.position]}: expected ${NAME[m.expected]}, seen ${NAME[m.seen]}`).join('; ')}
          {r.mismatches.length > 3 ? ` and ${r.mismatches.length - 3} more` : ''}
        </p>
      )}
    </div>
  );
}
