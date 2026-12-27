import { useEffect, useState } from 'react';
import type { SolveRecord } from '@cube/contracts';
import { formatAlg } from '@cube/engine';
import type { Step } from '@cube/coach';
import { analyzeCfopOnCloud } from '../camera/cloud-client.js';
import './DesktopReview.css';

export const desktopBuild = import.meta.env.VITE_CPTIMER_DESKTOP === '1';

interface Counts { turns: number; rotations: number; heuristic: number }
interface Decision {
  start: number;
  end: number;
  phase: string;
  grade: string;
  gradeBasis: string;
  gradeAlternative?: string;
  choiceLoss?: number;
  analysis?: { outerHtmCrossMinimum?: number };
  samePair?: { slot: string; played: Counts; alternativeCounts: Counts; alternative: string };
  pairOrder?: {
    playedFirst: string;
    alternativeFirst: string;
    played: { counts: Counts };
    alternative: { counts: Counts; moves: string };
  };
  lastSlotSkip?: {
    result: 'oll-skip' | 'eo-oriented';
    playedEoDone: boolean;
    played: Counts;
    alternative: string;
    alternativeCounts: Counts;
  };
}
type Review = { decisions: Decision[] };
const summary = ({ turns, rotations, heuristic }: Counts) =>
  `${turns} turns · ${rotations} rotations · ${heuristic} points`;

export function DesktopReview({ record, splits, jump, cloudVision }: {
  record: SolveRecord;
  splits: readonly Step[];
  jump: (ms: number) => void;
  cloudVision?: { endpoint: string; token?: string } | null;
}) {
  const [result, setResult] = useState<Review | null>(null);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const firstCross = splits.find(step => /cross$/.test(step.step))?.caseName;
  const cross = firstCross && /^[URFDLB]$/.test(firstCross) ? firstCross : 'D';
  const twoLook = splits.some(step => step.step === 'eoll' || step.step === 'cpll');
  const { startState, solved } = record;
  const moves = formatAlg(record.moves.map(entry => entry.move));
  const cloudEndpoint = cloudVision?.endpoint;
  const cloudToken = cloudVision?.token;

  useEffect(() => {
    if (!solved) return;
    const abort = new AbortController();
    setResult(null);
    setError('');
    // Defer dispatch so React's development effect replay cannot send a duplicate request.
    const timer = setTimeout(async () => {
      try {
        let reply: { decisions?: Decision[]; error?: string };
        if (desktopBuild) {
          const response = await fetch('/api/desktop/cfop', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ state: startState, moves, cross, twoLook }),
            signal: abort.signal,
          });
          reply = await response.json();
          if (!response.ok || !Array.isArray(reply.decisions)) throw new Error(reply.error ?? 'Review is unavailable.');
        } else if (cloudEndpoint) {
          reply = (await analyzeCfopOnCloud({
            endpoint: cloudEndpoint,
            token: cloudToken,
            state: startState,
            moves,
            cross,
            twoLook,
            signal: abort.signal,
          })) as { decisions?: Decision[]; error?: string };
          if (!Array.isArray(reply.decisions)) throw new Error(reply.error ?? 'Cloud review is unavailable.');
        } else {
          return;
        }
        if (!abort.signal.aborted) setResult(reply as Review);
      } catch (cause) {
        if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'Review is unavailable.');
      }
    }, 0);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [startState, moves, cross, twoLook, solved, attempt, cloudEndpoint, cloudToken]);

  if (!solved) return null;
  return (
    <section className="desktop-review" aria-label="CFOP decision review">
      <h3>CFOP decision review</h3>
      {error ? <p role="status">{error} <button type="button" onClick={() => retry(n => n + 1)}>Retry review</button></p>
        : !result ? <p role="status">Analyzing solved reconstruction…</p>
        : result.decisions.length === 0 ? <p>No CFOP decision points found.</p>
        : <>
            <p>Grades use the reconstructed moves. Scores are heuristic points.</p>
            {result.decisions.map(d => (
              <details key={d.start}>
                <summary><span>{d.phase.toUpperCase()} · Moves {d.start + 1}–{d.end}
                  {d.lastSlotSkip && <em className="review-chip" data-kind={d.lastSlotSkip.result}>
                    {d.lastSlotSkip.result === 'oll-skip' ? 'OLL skip missed' : 'EO insert'}
                  </em>}</span>
                  <strong data-grade={d.grade}>{d.grade}</strong></summary>
                <button type="button" onClick={() => jump(record.moves[d.start]?.startMs ?? 0)}>Jump to decision</button>
                <p>Played <code>{formatAlg(record.moves.slice(d.start, d.end).map(entry => entry.move))}</code></p>
                {d.phase === 'cross' && d.analysis?.outerHtmCrossMinimum !== undefined && (
                  <p className="review-meta">
                    Cross outer-HTM minimum: <strong>{d.analysis.outerHtmCrossMinimum}</strong> moves
                    {' '}(played {d.end - d.start} tokens).
                  </p>
                )}
                {d.lastSlotSkip && (
                  <div className="review-callout" data-kind={d.lastSlotSkip.result}>
                    <strong>
                      {d.lastSlotSkip.result === 'oll-skip'
                        ? 'Missed OLL skip on last slot'
                        : 'EO-preserving last-slot insert'}
                    </strong>
                    <p>
                      {summary(d.lastSlotSkip.played)} played / {summary(d.lastSlotSkip.alternativeCounts)} alternative<br />
                      <code>{d.lastSlotSkip.alternative}</code>
                    </p>
                  </div>
                )}
                {d.gradeAlternative !== undefined && <p>
                  {d.gradeBasis === 'same-state-replacement' ? 'Same-state replacement' : 'Reference through solved'}{' '}
                  <code>{d.gradeAlternative || 'No moves needed'}</code>
                </p>}
                {d.choiceLoss !== undefined && <p>{d.choiceLoss === 0 ? 'Equal score' :
                  `${Math.abs(d.choiceLoss)} points favor ${d.choiceLoss > 0 ? 'the reference' : 'the played choice'}.`}</p>}
                {d.samePair && <p>Same pair · {d.samePair.slot}<br />
                  {summary(d.samePair.played)} played / {summary(d.samePair.alternativeCounts)} alternative<br />
                  <code>{d.samePair.alternative}</code></p>}
                {d.pairOrder && <p>Pair order through F2L · {d.pairOrder.playedFirst} played first, {d.pairOrder.alternativeFirst} alternative<br />
                  {summary(d.pairOrder.played.counts)} played / {summary(d.pairOrder.alternative.counts)} alternative<br />
                  <code>{d.pairOrder.alternative.moves}</code></p>}
              </details>
            ))}
          </>}
    </section>
  );
}
