import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { analyse, splitAtPickup, stepCase, stepLabel, toSolveRecord, type Step, type StepAverage } from '@cube/coach';
import { applyMoves } from '@cube/engine';
import { formatMs, formatResult, type EventId, type Penalty, type Reconstruction } from '@cube/timer';
import Dexie from 'dexie';
import { canGradeSolve,gradePersonalSolve } from './solve-grade.js';
import { GradeBadge } from './GradeBadge.js';
import { db, type SolveRow } from '../data/db.js';
import { SolveVideo } from '../camera/SolveVideo.js';
import { StandaloneReconstructionImport } from '../camera/StandaloneReconstructionImport.js';
import type { PreviewMode } from '../data/settings.js';
import { moveText, type WideMoves } from '../notation.js';
import { describeSetup, findModel } from '../gear/catalogue.js';
import { describeLubeList, readLubes, withLubes } from '../gear/lubes.js';
import { useLubes } from '../gear/lubes-store.js';
import { scrambleTypeLabel } from '../scramble/index.js';
import type { CubeRow } from '../gear/types.js';
import { Icon, Modal } from './Modal.js';
import { Select } from './Select.js';
import { DEFAULT_APPEARANCE_CUBE, type CubeAppearance } from '../cube/appearance.js';
import { ScramblePreview } from './ScramblePreview.js';
import { SolveAnalysis } from './SolveAnalysis.js';
import { CuberPovSetup } from './CuberPovSetup.js';
import { downloadVisionJournal, lastVisionJournal } from '../camera/reconstruction-journal.js';
import { CENTRE_COLOUR, combine, gripOf, poseAt } from '../cube3d/pov.js';
import { pairColourTags } from './pair-colours.js';
import './SolveDialog.css';
const ExportVideoDialog = lazy(() => import('./ExportVideoDialog.js').then(m => ({ default: m.ExportVideoDialog })));

interface Props {
  /** How wide turns are written (settings). */
  wideMoves?: WideMoves;
  solve: SolveRow | null;
  number: number;
  event: EventId;
  previewMode: PreviewMode;
  cube?: CubeAppearance;
  decimals: 2 | 3;
  onClose: () => void;
  onPenalty: (penalty: Penalty) => void;
  onComment: (comment: string) => void;
  /** Every cube the user has; the picker offers this event's. */
  cubes: readonly CubeRow[];
  onCube: (cube: CubeRow | undefined) => void;
  onDelete: () => void;
  onPrevious: (() => void) | null;
  onNext: (() => void) | null;
  stepAverages: readonly StepAverage[];
  /** Reconstruct this solve locally from its video (3×3 with a scramble). */
  onReconstruct?: (() => void) | null;
  /** What reconstruction is doing for this solve right now, if anything. */
  reconstructNote?: string | null;
  reconstructBusy?: boolean;
  /** 0..1 progress value for the loading bar, or null when idle/indeterminate. */
  reconstructProgress?: number | null;
  /** Optional Modal cloud GPU endpoint for CFOP decision review. */
  cloudVision?: { endpoint: string; token?: string } | null;
}

const PENALTIES: readonly Penalty[] = ['OK', '+2', 'DNF'];
const SOLVED_CUBE = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';
/** Inferred notation grip for older reconstructions, not a confirmed Cuber POV. */
function startOrientation(moves: Reconstruction['moves']): string | undefined {
  const prefix = splitAtPickup([...moves].sort((a, b) => a.startMs - b.startMs)).prefix;
  if (prefix.length === 0) return undefined;
  const s = applyMoves(SOLVED_CUBE, prefix.map((m) => m.move));
  const top = s[4]!;
  const front = s[22]!;
  if (top === 'U' && front === 'F') return undefined;
  return `${CENTRE_COLOUR[top as keyof typeof CENTRE_COLOUR]} up · ${CENTRE_COLOUR[front as keyof typeof CENTRE_COLOUR]} in notation front`;
}

/** One line of the reconstruction: a step (or the inspection) with its moves and time. */
interface ReconLine {
  key: string;
  label: string;
  tag?: string;
  /** Seconds; undefined when unknown. */
  seconds?: number;
  moves: string;
}

/**
 * Groups the moves under the step they belong to: a move goes to the first
 * step that ends at or after it. Moves made during inspection are not part of
 * the solve; they only set the starting orientation (see `startOrientation`).
 */
function buildReconLines(
  record: ReturnType<typeof toSolveRecord>,
  inspection: Reconstruction['moves'],
  steps: readonly Step[],
  wide: WideMoves = 'lower',
): ReconLine[] {
  const pairTags = pairColourTags(record, steps);
  const sorted = [...record.moves].sort((a, b) => a.startMs - b.startMs);
  const lines: ReconLine[] = [];
  if(inspection.length)lines.push({key:'inspection',label:'Inspection',moves:inspection.map(m=>moveText(m.move,wide)).join(' ')});
  if (steps.length === 0) {
    const rest = sorted.map((m) => moveText(m.move, wide));
    if (rest.length) lines.push({ key: 'moves', label: 'Moves', moves: rest.join(' ') });
    return lines;
  }
  const groups: string[][] = steps.map(() => []);
  for (const tm of sorted) {
    const found = steps.findIndex((s) => s.endMs >= tm.endMs);
    groups[found === -1 ? steps.length - 1 : found]!.push(moveText(tm.move, wide));
  }
  steps.forEach((s, i) => {
    lines.push({
      key: `${i}-${s.step}`,
      label: stepLabel(s),
      tag: pairTags.get(i) ?? stepCase(s),
      seconds: (s.endMs - s.startMs) / 1000,
      moves: groups[i]!.join(' '),
    });
  });
  return lines;
}

/** Plain text for the clipboard: one step per line, `moves // label tag`. */
const reconText = (lines: readonly ReconLine[]) =>
  lines.map((l) => `${l.moves} // ${l.label}${l.tag ? ` ${l.tag}` : ''}`.trimStart()).join('\n');

/** Copies `text`, then shows a check and "Copied" for 1.2 s. Reset by remounting (key it on the solve). */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard unavailable (insecure context or denied): nothing to show.
    }
  };
  return (
    <button
      type="button"
      className={copied ? 'icon-button solve-copy copied' : 'icon-button solve-copy'}
      aria-label={copied ? 'Copied' : `Copy ${label.toLowerCase()}`}
      title={copied ? 'Copied' : `Copy ${label.toLowerCase()}`}
      onClick={copy}
    >
      {copied && <span className="solve-copied" role="status">Copied</span>}
      <Icon name={copied ? 'check' : 'copy'} size={15} />
    </button>
  );
}

/** One solve: time, penalty, scramble and its preview, date, inspection and comment. */
export function SolveDialog(props: Props) {
  const startReconstruction = () => props.onReconstruct?.();
  const {
    solve,
    number,
    event,
    previewMode,
    cube,
    decimals,
    onClose,
    onPenalty,
    onComment,
    cubes,
    onCube,
    onDelete,
    onPrevious,
    onNext,
    stepAverages,
  } = props;
  const reconstructed = solve?.reconstruction ? { ...solve, reconstruction: solve.reconstruction } : null;
  const video = useLiveQuery(() => (solve ? db.videos.get(solve.id) : undefined), [solve?.id]);
  const eligibleForGrade=event==='333'&&solve&&canGradeSolve(solve);
  const gradeHistory=useLiveQuery<SolveRow[]|undefined>(()=>{
    if(!solve||!eligibleForGrade) return undefined;
    return db.solves.where('[sessionId+finishedAt]')
      .between([solve.sessionId,Dexie.minKey],[solve.sessionId,solve.finishedAt],true,false)
      .reverse().filter(row=>row.reconstruction?.source===solve.reconstruction?.source&&canGradeSolve(row))
      .limit(150).toArray();
  },[solve?.sessionId,solve?.finishedAt,solve?.reconstruction?.source,eligibleForGrade]);
  const gradeResult=useMemo(()=>solve&&gradeHistory?gradePersonalSolve(solve,gradeHistory):undefined,[solve,gradeHistory]);
  const [setupId, setSetupId] = useState<string>();
  const [exportId, setExportId] = useState<string>();
  const settingPov = solve !== null && setupId === solve.id;
  const rawStart = solve?.cameraPoses && poseAt(solve.cameraPoses, 0);
  const startPose = solve?.cuberPov ?? (rawStart && solve?.povTransform ? combine(solve.povTransform, rawStart) : undefined);
  const confirmedGrip = startPose ? gripOf(startPose) : undefined;
  useEffect(() => { setSetupId(undefined); }, [solve?.id]);
  const record = useMemo(
    () => (solve?.reconstruction ? toSolveRecord({ ...solve, reconstruction: solve.reconstruction }) : null),
    [solve],
  );
  const analysis = useMemo(
    () => (record ? analyse(record) : null),
    [record],
  );
  const splits = useMemo(
    () => (analysis ? analysis.splits.map((s) => ({ label: stepLabel(s), atMs: s.endMs })) : []),
    [analysis],
  );
  const reconLines = useMemo(
    () =>
      solve?.reconstruction && record && analysis
        ? buildReconLines(record, splitAtPickup(solve.reconstruction.moves).prefix, analysis.splits, props.wideMoves)
        : [],
    [solve, record, analysis],
  );
  const orientation = useMemo(
    () => (solve?.reconstruction ? startOrientation(solve.reconstruction.moves) : undefined),
    [solve],
  );
  const reconCopy = useMemo(() => reconText(reconLines), [reconLines]);
  const wide = Boolean(reconstructed || video);
  const [comment, setComment] = useState(solve?.comment ?? '');
  useEffect(() => setComment(solve?.comment ?? ''), [solve?.id, solve?.comment]);

  // Grow the comment box with its text: no inner scrollbar for normal comments.
  const commentRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = commentRef.current;
    if (!el) return;
    const fit = () => {
      // The dialog is still display:none on the first render: nothing can be measured yet.
      if (el.clientWidth === 0) return;
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    };
    fit();
    // The box gets its width when the dialog opens (and when the window resizes): fit again then.
    let width = el.clientWidth;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    ro.observe(el);
    return () => { ro.disconnect(); cancelAnimationFrame(frame); };
  }, [comment, solve?.id]);

  const saveComment = () => {
    if (solve && comment !== (solve.comment ?? '')) onComment(comment);
  };

  const lubes = useLubes();
  const solveCube = solve?.cubeId === undefined ? undefined : cubes.find((c) => c.id === solve.cubeId);
  const cubeChoices = cubes.filter((c) => c.event === event && (!c.archived || c.id === solve?.cubeId));
  const cubeModel = solveCube?.modelId ? findModel(solveCube.modelId) : undefined;
  const cubeSummary = solve?.cubeSetup
    ? [
        cubeModel ? describeSetup(cubeModel, withLubes(solve.cubeSetup, [])) : '',
        // Names come from the lube list; a deleted lube reads from the solve's own snapshot.
        describeLubeList(readLubes(solve.cubeSetup), lubes),
      ].filter(Boolean).join(' · ')
    : '';

  const finished = solve ? new Date(solve.finishedAt) : null;

  return (
    <Modal
      open={solve !== null}
      onClose={onClose}
      title={`Solve ${number}`}
      className={wide ? 'solve-dialog solve-page wide' : 'solve-dialog'}
    >
      {solve && finished && (
        <div className={wide ? 'solve-view with-analysis' : 'solve-view'}>
          <div className="solve-main">
            <div className="solve-nav">
              <button
                type="button"
                className="icon-button"
                aria-label="Previous solve"
                disabled={!onPrevious}
                onClick={() => onPrevious?.()}
              >
                <Icon name="left" size={22} />
              </button>
              <div className="solve-time">
                <span>{formatResult(solve, { decimals })}</span>
                {gradeResult?.grade && <GradeBadge grade={gradeResult.grade} />}
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Next solve"
                disabled={!onNext}
                onClick={() => onNext?.()}
              >
                <Icon name="right" size={22} />
              </button>
            </div>
            <p
              className="solve-raw muted"
              title="The big time is truncated to the displayed decimals (WCA rule), not rounded. This is the exact timer reading."
            >
              Raw {formatMs(solve.timeMs, { decimals: 3 })} s
            </p>
            <div className="solve-penalty">
              <div className="segmented" role="group" aria-label="Penalty">
                {PENALTIES.map((p) => (
                  <button type="button" key={p} aria-pressed={solve.penalty === p} onClick={() => onPenalty(p)}>
                    {p}
                  </button>
                ))}
              </div>
            </div>
            {solve.videoPenalty && !solve.penaltyManual && solve.videoPenalty.applied === solve.penalty && (
              <p className="solve-raw muted">{solve.penalty} from the camera finish check (practice rule)</p>
            )}
            <dl className="solve-facts">
              <div>
                <dt className="solve-label">Date</dt>
                <dd>{finished.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</dd>
              </div>
              <div>
                <dt className="solve-label">Time</dt>
                <dd>{finished.toLocaleTimeString()}</dd>
              </div>
              {solve.scrambleType && solve.scrambleType !== 'wca' && (
                <div>
                  <dt className="solve-label">Scramble type</dt>
                  <dd>{scrambleTypeLabel(event, solve.scrambleType)}</dd>
                </div>
              )}
              {solve.inspectionMs !== undefined && (
                <div>
                  <dt className="solve-label">Inspection</dt>
                  <dd>{formatMs(solve.inspectionMs, { decimals: 1 })} s</dd>
                </div>
              )}
            </dl>
            {(cubeChoices.length > 0 || solve.cubeId !== undefined) && (
              <div className="field solve-cube">
                <span className="solve-label">Cube</span>
                <Select
                  className="select-fill"
                  label="Cube"
                  value={solve.cubeId ?? ''}
                  options={[
                    { value: '', label: 'None' },
                    ...(solve.cubeId !== undefined && !solveCube ? [{ value: solve.cubeId, label: 'Removed cube' }] : []),
                    ...cubeChoices.map((c) => ({ value: c.id, label: c.name })),
                  ]}
                  onChange={(v) => onCube(cubes.find((c) => c.id === v))}
                />
                {cubeSummary && <span className="solve-cube-setup muted">{cubeSummary}</span>}
              </div>
            )}
            <div className="solve-block">
              <div className="solve-block-head">
                <span className="solve-label">Scramble</span>
                {solve.scramble && <CopyButton key={`s${solve.id}`} text={solve.scramble} label="Scramble" />}
              </div>
              <p className="solve-scramble">{solve.scramble || <span className="muted">No scramble recorded</span>}</p>
            </div>
            {reconLines.length > 0 && (
              <div className="solve-block">
                <div className="solve-block-head">
                  <span className="solve-label">Reconstruction</span>
                  <CopyButton key={`r${solve.id}`} text={reconCopy} label="Reconstruction" />
                </div>
                {confirmedGrip ? <p className="muted recon-orient">Cuber POV: {CENTRE_COLOUR[confirmedGrip.top]} up · {CENTRE_COLOUR[confirmedGrip.front]} toward you</p>
                  : orientation && <p className="muted recon-orient">Inferred start: {orientation}</p>}
                <ul className="recon-list">
                  {reconLines.map((l) => (
                    <li key={l.key} className="recon-line">
                      <span className="recon-step">
                        <span className="recon-label">{l.label}</span>
                        {l.tag && <span className="recon-tag">{l.tag}</span>}
                      </span>
                      <span className="recon-moves">{l.moves || <span className="muted">no moves</span>}</span>
                      {l.seconds !== undefined && <span className="recon-time">{l.seconds.toFixed(2)}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <label className="field solve-comment">
              <span className="solve-label">Comment</span>
              <textarea
                ref={commentRef}
                value={comment}
                rows={3}
                placeholder="Lockup on the last pair, skipped OLL…"
                onChange={(e) => setComment(e.target.value)}
                onBlur={saveComment}
              />
            </label>
            <div className="solve-actions">
              <span title={!video ? 'No recording is stored for this solve' : undefined}><button type="button" disabled={!video} onClick={() => setExportId(solve.id)}>Export video</button></span>
              <button type="button" className="danger ghost" onClick={onDelete}>
                <Icon name="trash" /> Delete solve
              </button>
            </div>
          </div>
          <div className="solve-side">
            {video && !reconstructed && !settingPov && <SolveVideo video={video} splits={splits} decimals={decimals} />}
            {video && solve.scramble && !settingPov && (
              <div className="solve-recon">
                <button type="button" className="ghost" onClick={() => setSetupId(solve.id)} disabled={props.reconstructBusy}>
                  {solve.cuberPov || solve.povTransform ? 'Adjust Cuber POV' : 'Set Cuber POV'}
                </button>
                {props.onReconstruct && <button type="button" className="ghost" onClick={() => (solve.cuberPov || solve.povTransform) ? startReconstruction() : setSetupId(solve.id)} disabled={props.reconstructBusy}>
                  {props.reconstructNote?.startsWith("Couldn't reconstruct:") ? 'Retry reconstruction' : solve.reconstruction?.source === 'video' ? 'Reconstruct again from video' : 'Reconstruct from video'}
                </button>}
                {props.onReconstruct && <>
                  <span className="muted">
                    {props.cloudVision
                      ? 'Cloud GPU (Modal) is enabled: the clip uploads to your endpoint for T4 inference + CFOP analysis and is deleted immediately after processing.'
                      : 'Runs on this device. WebGPU is used when available; otherwise reconstruction falls back to slower CPU WASM. Verified model weights are cached on this device after their first direct download from the original public source; the recording stays here.'}
                  </span>
                </>}
                {props.reconstructBusy && (
                  <div
                    className="solve-recon-progress"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={props.reconstructProgress !== null && props.reconstructProgress !== undefined ? Math.round(props.reconstructProgress * 100) : undefined}
                    aria-label="Reconstruction progress"
                  >
                    <div
                      className={props.reconstructProgress !== null && props.reconstructProgress !== undefined && props.reconstructProgress < 0.89 ? 'solve-recon-bar' : 'solve-recon-bar indeterminate'}
                      style={
                        props.reconstructProgress !== null && props.reconstructProgress !== undefined && props.reconstructProgress < 0.89
                          ? { width: `${Math.max(4, Math.min(100, Math.round(props.reconstructProgress * 100)))}%` }
                          : undefined
                      }
                    />
                  </div>
                )}
                {props.reconstructNote && <span className="muted">{props.reconstructNote}</span>}
                {props.reconstructNote?.startsWith("Couldn't reconstruct:") && lastVisionJournal()?.solveId === solve.id && (
                  <button type="button" className="ghost" onClick={() => downloadVisionJournal()}>Download diagnostics</button>
                )}
              </div>
            )}
            {event === '333' && video && solve.scramble && !settingPov && (
              <StandaloneReconstructionImport solve={solve} video={video} startPose={startPose} />
            )}
            {video && settingPov ? (
              <CuberPovSetup key={solve.id} video={video} scramble={solve.scramble} initial={startPose} appearance={cube}
                canReconstruct={Boolean(props.onReconstruct) && !props.reconstructBusy} onCancel={() => setSetupId(undefined)}
                onSave={async (q, run) => {
                  if (!(await db.solves.update(solve.id, { cuberPov: q }))) throw new Error('Solve no longer exists');
                  setSetupId(undefined);
                  if (run) startReconstruction();
                }} />
            ) : reconstructed ? (
              <SolveAnalysis key={solve.id} solve={reconstructed} averages={stepAverages} appearance={cube} video={video} cloudVision={props.cloudVision} />
            ) : (
              solve.scramble && (
                <div className="solve-preview">
                  <ScramblePreview event={event} scramble={solve.scramble} mode={previewMode} appearance={cube ?? DEFAULT_APPEARANCE_CUBE} />
                </div>
              )
            )}
          </div>
        </div>
      )}
      {solve && video && exportId === solve.id && <Suspense fallback={<p role="status">Loading video export…</p>}><ExportVideoDialog key={solve.id} solve={solve} video={video} grade={gradeResult?.grade??undefined} onClose={() => setExportId(undefined)} /></Suspense>}
    </Modal>
  );
}
