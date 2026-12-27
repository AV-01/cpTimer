import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { analyse, diagnose, pickupPrefixAlg, splitAtPickup, stepCase, stepLabel, toSolveRecord, type Step, type StepAverage } from '@cube/coach';
import type { Reconstruction, Solve } from '@cube/timer';
import type { CubeAppearance } from '../cube/appearance.js';
import type { VideoRow } from '../data/db.js';
import { CubeView } from '../cube3d/CubeView.js';
import { DEFAULT_VIEW, focusAt, focusViews } from '../cube3d/focus.js';
import { poseAt, replayView, viewForPose, viewPose, type FollowMode, type Orientation, type PoseSample } from '../cube3d/pov.js';
import { solvePovTrack } from '../camera/camera-pose-track.js';
import { stateAt } from '../cube3d/state.js';
import { Icon } from './Modal.js';
import { fitLabel } from './timeline-labels.js';
import { pairColourTags } from './pair-colours.js';
import { DesktopReview, desktopBuild } from './DesktopReview.js';
import './SolveAnalysis.css';

interface Props {
  solve: Solve & { reconstruction: Reconstruction; cuberPov?: Orientation; cameraPoses?: PoseSample[]; povTransform?: Orientation | null };
  /** The session's step averages, to compare this solve against. */
  averages: readonly StepAverage[];
  /** Cube look from settings. */
  appearance?: CubeAppearance;
  /** The solve's recording: primary view and replay clock. */
  video?: VideoRow;
  /** Optional Modal cloud GPU endpoint for CFOP decision review on web. */
  cloudVision?: { endpoint: string; token?: string } | null;
}

const sec = (ms: number) => (ms / 1000).toFixed(2);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const SPEEDS = [0.25, 0.5, 1] as const;
const FOLLOW_MODES = [['off', 'Off'], ['exact', 'Exact'], ['rough', 'Rough']] as const;
const FALLBACK_VIEW = viewPose(DEFAULT_VIEW);

const SOURCE_LABEL: Record<Reconstruction['source'], string> = {
  virtual: 'the virtual cube',
  smartcube: 'the smart cube',
  video: 'the video',
  archive: 'a public reconstruction',
};

const stepTime = (s: Step) => s.recognitionMs + s.executionMs;

function Glyph({ d, fill }: { d: string; fill?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'} stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
const PLAY = 'M7 4.5v15l12-7.5z';
const PAUSE = 'M7 5v14M17 5v14';
const RESTART = 'M4 4v6h6M4.6 14a8 8 0 1 0 1.6-8.4L4 10';

/** Replay, step splits, TPS and the coach's notes for a solve with moves. */
export function SolveAnalysis({ solve, averages, appearance, video, cloudVision }: Props) {
  const record = useMemo(() => toSolveRecord(solve), [solve]);
  const analysis = useMemo(() => analyse(record), [record]);
  const pairTags = useMemo(() => pairColourTags(record, analysis.splits), [record, analysis.splits]);
  const tips = analysis.insights.filter((i) => i.tone === 'tip');
  const good = analysis.insights.filter((i) => i.tone === 'good');
  const diagnosis = useMemo(() => {
    try { return diagnose(toSolveRecord(solve), analysis, averages); } catch { return null; }
  }, [solve, analysis, averages]);
  const avgByStep = useMemo(() => new Map(averages.map((a) => [a.step, a])), [averages]);
  // The replay starts at pickup: inspection moves only orient the scrambled cube.
  const { moves, scramble } = useMemo(() => {
    const { prefix, moves } = splitAtPickup(solve.reconstruction.moves);
    return { moves, scramble: `${solve.scramble} ${pickupPrefixAlg(prefix)}`.trim() };
  }, [solve.reconstruction.moves, solve.scramble]);
  const focusSegs = useMemo(() => {
    try { return focusViews(scramble, moves, analysis.splits); } catch { return []; }
  }, [scramble, moves, analysis.splits]);
  const start = 0;
  const timerStop = Math.max(solve.timeMs, 0);
  const end = video ? Math.max(timerStop, video.markers.durationMs - video.markers.startMs) : timerStop;
  const duration = Math.max(end, analysis.totalMs, 1);

  const [timeMs, setTimeMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(1);
  const [follow, setFollow] = useState<FollowMode>(() => {
    try {
      const value = localStorage.getItem('cube.follow');
      return value === 'exact' || value === 'rough' || value === 'off' ? value : value === '0' ? 'off' : 'rough';
    } catch { return 'rough'; }
  });
  const [manual, setManual] = useState<Orientation>();
  const [showCube, setShowCube] = useState(true);
  const setFollowSaved = (mode: FollowMode) => {
    setFollow(mode);
    if (mode !== 'off') setManual(undefined);
    try { localStorage.setItem('cube.follow', mode); } catch { /* storage unavailable */ }
  };
  const track = useMemo(() => solvePovTrack(solve.cameraPoses ?? [], solve.cuberPov, solve.povTransform), [solve.cuberPov, solve.cameraPoses, solve.povTransform]);
  const startView = useMemo(() => {
    const pose = solve.cuberPov ?? poseAt(track, 0);
    if (!pose) return FALLBACK_VIEW;
    try { return viewForPose(pose, stateAt(scramble, moves, 0)); } catch { return FALLBACK_VIEW; }
  }, [solve.cuberPov, track, scramble, moves]);
  const physical = poseAt(track, timeMs);
  let measured: Orientation | undefined;
  if (physical && follow !== 'off') {
    try { measured = viewForPose(physical, stateAt(scramble, moves, timeMs)); } catch { /* no rendering for malformed scrambles */ }
  }
  const focus = focusAt(focusSegs, timeMs);
  const rotation = replayView(follow, measured, manual ?? startView, focus ? viewPose(focus) : undefined, (solve.cuberPov || solve.povTransform) ? clamp(timeMs / 400, 0, 1) : 1);
  const poseStatus = follow === 'off' ? 'Fixed view' : !solve.cuberPov && !solve.povTransform && video ? 'Starting POV not set'
    : !track.length ? 'No tilt track' : physical ? '' : 'Pose unavailable here';
  const [picked, setPicked] = useState<number | null>(null);
  const timeRef = useRef(0);
  const root = useRef<HTMLElement>(null);

  // The recording, when there is one, is the clock: replay time = video time - the timer start in the video.
  const videoEl = useRef<HTMLVideoElement>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!video) { setVideoUrl(null); return; }
    const u = URL.createObjectURL(video.blob);
    setVideoUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [video]);
  const offset = video?.markers.startMs ?? 0;

  const seek = useCallback((t: number) => {
    const v = clamp(t, start, end);
    timeRef.current = v;
    setTimeMs(v);
    const el = videoEl.current;
    if (el && Math.abs(el.currentTime * 1000 - (offset + v)) > 20) el.currentTime = (offset + v) / 1000;
  }, [start, end, offset]);

  // MediaRecorder WebM may report Infinity at metadata time. Seek to the marker,
  // not the end of the recording; that can race the first playback tick.
  const onVideoLoaded = () => {
    const el = videoEl.current;
    if (!el) return;
    el.currentTime = (offset + timeRef.current) / 1000;
  };
  const onVideoEnded = () => {
    const el = videoEl.current;
    if (el) seek(el.currentTime * 1000 - offset);
    setPlaying(false);
  };
  useEffect(() => { if (videoEl.current) videoEl.current.playbackRate = speed; }, [speed, videoUrl]);

  useEffect(() => { setPlaying(false); seek(start); }, [start, seek]);

  useEffect(() => {
    if (!playing) return;
    const el = videoEl.current;
    if (el) void el.play().catch(() => setPlaying(false));
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      // With a recording, follow the video's own clock so the cube never drifts from the footage.
      const next = el ? (el.readyState && !el.seeking ? Math.max(start, el.currentTime * 1000 - offset) : timeRef.current)
        : video ? timeRef.current : timeRef.current + (now - last) * speed;
      last = now;
      if (next >= end) {
        seek(end);
        setPlaying(false);
        return;
      }
      timeRef.current = next;
      setTimeMs(next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); el?.pause(); };
  }, [playing, speed, start, end, seek, offset, video, videoUrl]);

  const togglePlay = () => {
    if (playing) {
      const el = videoEl.current;
      if (el) {
        el.pause();
        if (el.readyState && !el.seeking) {
          const t = clamp(el.currentTime * 1000 - offset, start, end);
          timeRef.current = t;
          setTimeMs(t);
        }
      }
      setPlaying(false);
      return;
    }
    if (timeRef.current >= end) seek(start);
    setPlaying(true);
  };

  const stepMove = (dir: 1 | -1) => {
    setPlaying(false);
    const t = timeRef.current;
    if (dir > 0) {
      const next = moves.find((m) => m.endMs > t + 1);
      seek(next ? next.endMs : end);
    } else {
      const prev = [...moves].reverse().find((m) => m.endMs < t - 1);
      seek(prev ? prev.endMs : start);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const el = e.target as HTMLElement;
    if (el.closest('input, textarea, select')) return;
    if (e.key === ' ' && !el.closest('button')) {
      e.preventDefault();
      e.stopPropagation();
      togglePlay();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      stepMove(1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      stepMove(-1);
    }
  };

  const activeIdx = useMemo(() => {
    if (picked !== null && !playing && timeMs >= (analysis.splits[picked]?.startMs ?? Infinity)
      && timeMs <= (analysis.splits[picked]?.endMs ?? -1)) return picked;
    let idx = -1;
    analysis.splits.forEach((s, i) => { if (timeMs >= s.startMs) idx = i; });
    return idx;
  }, [analysis.splits, timeMs, picked, playing]);

  const seekToStep = (i: number) => {
    const s = analysis.splits[i];
    if (!s) return;
    setPlaying(false);
    setPicked(i);
    seek(s.startMs);
  };

  return (
    <section className="analysis sa" aria-label="Solve analysis" ref={root} onKeyDown={onKeyDown}>
      <div className={video ? 'sa-stage with-video' : 'sa-stage'}>
        {videoUrl && (
          <video ref={videoEl} className="sa-video" src={videoUrl} playsInline preload="auto"
            onLoadedMetadata={onVideoLoaded} onEnded={onVideoEnded} onClick={togglePlay} aria-label="Solve video" />
        )}
        {(!video || showCube) && <div className="sa-cube-pane">
          {video && <div className="sa-cube-caption">Cuber POV{poseStatus && <small>{poseStatus}</small>}</div>}
          <CubeView className="sa-cube" scramble={scramble} moves={moves} timeMs={timeMs} appearance={appearance}
            rotation={rotation} onRotate={(q) => { setManual(q); if (follow !== 'off') setFollowSaved('off'); }} />
        </div>}
      </div>

      <div className="sa-transport" role="group" aria-label="Replay controls">
        <button type="button" className="sa-btn" aria-label="Restart" title="Restart" onClick={() => { setPlaying(false); seek(start); }}>
          <Glyph d={RESTART} />
        </button>
        <button type="button" className="sa-btn" aria-label="Previous move" title="Previous move (←)" onClick={() => stepMove(-1)}>
          <Icon name="left" size={16} />
        </button>
        <button type="button" className="sa-btn sa-play" aria-label={playing ? 'Pause' : 'Play'} title="Play / pause (Space)" onClick={togglePlay}>
          <Glyph d={playing ? PAUSE : PLAY} fill={!playing} />
        </button>
        <button type="button" className="sa-btn" aria-label="Next move" title="Next move (→)" onClick={() => stepMove(1)}>
          <Icon name="right" size={16} />
        </button>
        <output className="sa-time" aria-label="Replay time">{sec(timeMs)}</output>
        {video && end > timerStop && <button type="button" className="sa-speed" title="Jump to the timer stop; the video continues after it"
          onClick={() => { setPlaying(false); seek(timerStop); }}>{timeMs > timerStop + 20 ? 'After stop' : 'Timer stop'}</button>}
        {video && <button type="button" className="sa-follow" aria-pressed={showCube} onClick={() => setShowCube(!showCube)}>{showCube ? 'Hide cube' : 'Show cube'}</button>}
        <div className="sa-modes" role="group" aria-label="Cuber POV follow mode">
          {FOLLOW_MODES.map(([mode, label]) => <button key={mode} type="button" className={`sa-speed${follow === mode ? ' on' : ''}`}
            aria-pressed={follow === mode} title={{ off: 'Keep the viewpoint fixed', exact: 'Use measured tilt and rotation when available', rough: 'Follow the solve with a clearer angle for pairs and cases' }[mode]}
            onClick={() => setFollowSaved(mode)}>{label}</button>)}
        </div>
        <div className="sa-speeds" role="group" aria-label="Speed">
          {SPEEDS.map((s) => (
            <button key={s} type="button" className={`sa-speed${s === speed ? ' on' : ''}`} aria-pressed={s === speed} onClick={() => setSpeed(s)}>
              {s}×
            </button>
          ))}
        </div>
      </div>

      <Timeline tags={pairTags} splits={analysis.splits} duration={duration} timeMs={timeMs} activeIdx={activeIdx}
        onSeek={(t) => { setPlaying(false); setPicked(null); seek(t); }} />

      <dl className="analysis-numbers">
        <div><dt>Moves</dt><dd>{analysis.moveCount}</dd></div>
        <div><dt>TPS</dt><dd>{analysis.tps.toFixed(2)}</dd></div>
        <div><dt>Turning TPS</dt><dd>{analysis.executionTps.toFixed(2)}</dd></div>
        <div><dt>Pause</dt><dd>{sec(analysis.recognitionMs)} s</dd></div>
      </dl>

      {(diagnosis || analysis.insights.length > 0) && (
        <div className="coach sa-coach">
          <h3>Coach</h3>
          {(diagnosis || tips.length > 0) && (
            <section className={`sa-wrong${diagnosis?.clean ? ' clean' : ''}`}>
              <h4>What went wrong</h4>
              {diagnosis ? (
                <>
                  <p className="sa-wrong-head">{diagnosis.headline}</p>
                  {diagnosis.findings.length > 0 && (
                    <ol className="sa-wrong-list">
                      {diagnosis.findings.map((f) => (
                        <li key={f.id} className={`sa-finding sev-${f.severity}`}>
                          <span className="sa-cost" title="Estimated time lost">−{sec(f.costMs)} s</span>
                          <p>{f.message}</p>
                          <button type="button" className="text-button" title="Show this in the replay"
                            onClick={() => { setPlaying(false); setPicked(null); seek(f.fromMs); }}>
                            Jump to {sec(f.fromMs)} s
                          </button>
                        </li>
                      ))}
                    </ol>
                  )}
                </>
              ) : (
                <ul>{tips.map((i) => <InsightItem key={i.title} insight={i} />)}</ul>
              )}
            </section>
          )}
          {good.length > 0 && (
            <section className="sa-well">
              <h4>What went well</h4>
              <ul>{good.map((i) => <InsightItem key={i.title} insight={i} />)}</ul>
            </section>
          )}
        </div>
      )}

      {analysis.splits.length > 0 && (
        <div className="sa-table-wrap">
          <table className="splits sa-table">
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col">Moves</th>
                <th scope="col">Pause</th>
                <th scope="col">Turning</th>
                <th scope="col">Time</th>
                <th scope="col">vs avg</th>
              </tr>
            </thead>
            <tbody>
              {analysis.splits.map((s, i) => {
                const time = stepTime(s);
                const avg = avgByStep.get(s.step);
                const diff = avg && avg.count > 1 ? time - avg.meanMs : null;
                const share = duration > 0 ? time / duration : 0;
                const tag = pairTags.get(i) ?? stepCase(s);
                return (
                  <tr key={`${s.step}-${i}`} className={i === activeIdx ? 'active' : undefined} onClick={() => seekToStep(i)}>
                    <th scope="row">
                      <button type="button" className="sa-row-btn" onClick={(e) => { e.stopPropagation(); seekToStep(i); }}>
                        {stepLabel(s)}
                      </button>
                      {tag && <span className="case">{tag}</span>}
                    </th>
                    <td>{s.moveCount}</td>
                    <td>{sec(s.recognitionMs)}</td>
                    <td>{sec(s.executionMs)}</td>
                    <td className="sa-time-cell">
                      <span className="split-bar" style={{ width: `${Math.max(4, share * 100)}%` }} />
                      <span className="sa-time-num">{sec(time)}</span>
                    </td>
                    <td className={diff === null ? 'muted' : diff > 0 ? 'slower' : 'faster'}>
                      {diff === null ? '–' : `${diff > 0 ? '+' : '−'}${sec(Math.abs(diff))}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {analysis.insights.length === 0 && <p className="muted sa-none">Nothing stands out in this solve. Keep going.</p>}
      {(desktopBuild || cloudVision) && <DesktopReview record={record} splits={analysis.splits}
        cloudVision={cloudVision}
        jump={(time) => { setPlaying(false); setPicked(null); seek(time); }} />}
      <p className="muted coach-source">
        Moves from {SOURCE_LABEL[solve.reconstruction.source]}. Step detection assumes CFOP.
      </p>
    </section>
  );
}

function Timeline({ splits, duration, timeMs, activeIdx, onSeek, tags }: {
  tags: Map<number, string>;
  splits: readonly Step[];
  duration: number;
  timeMs: number;
  activeIdx: number;
  onSeek: (t: number) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ i: number; x: number } | null>(null);
  const dragging = useRef(false);
  const [barPx, setBarPx] = useState(0);
  useEffect(() => {
    const el = bar.current;
    if (!el) return;
    const measure = () => setBarPx(el.getBoundingClientRect().width);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const total = duration;
  const pos = (ms: number) => (ms / total) * 100;

  const timeAt = (e: PointerEvent) => {
    const r = bar.current!.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width, 0, 1) * total;
  };

  return (
    <div className="sa-timeline-wrap">
      <div
        className="sa-timeline"
        ref={bar}
        role="slider"
        tabIndex={-1}
        aria-label="Solve timeline"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(timeMs)}
        onPointerDown={(e) => {
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          onSeek(timeAt(e));
        }}
        onPointerMove={(e) => {
          if (dragging.current) onSeek(timeAt(e));
          const t = timeAt(e);
          const i = splits.findIndex((s) => t >= s.startMs && t <= s.endMs);
          const r = bar.current!.getBoundingClientRect();
          setHover(i >= 0 ? { i, x: e.clientX - r.left } : null);
        }}
        onPointerUp={() => { dragging.current = false; }}
        onPointerCancel={() => { dragging.current = false; }}
        onPointerLeave={() => setHover(null)}
      >
        {splits.map((s, i) => {
          const time = stepTime(s);
          const left = pos(s.startMs);
          const width = (s.endMs - s.startMs) / total * 100;
          const pausePct = time > 0 ? (s.recognitionMs / time) * 100 : 0;
          return (
            <div key={`${s.step}-${i}`} className={`sa-seg${i === activeIdx ? ' active' : ''}`} style={{ left: `${left}%`, width: `${width}%` }}>
              <span className="sa-seg-pause" style={{ width: `${pausePct}%` }} />
              <span className="sa-seg-turn" />
            </div>
          );
        })}
        <div className="sa-playhead" style={{ left: `${clamp(pos(timeMs), 0, 100)}%` }} />
        {hover && splits[hover.i] && (
          <div className="sa-tip" style={{ left: `${hover.x}px` }} role="tooltip">
            <strong>{stepLabel(splits[hover.i]!)}</strong>
            {(tags.get(hover.i) ?? stepCase(splits[hover.i]!)) && <span className="case">{tags.get(hover.i) ?? stepCase(splits[hover.i]!)}</span>}
            <div>
              {sec(stepTime(splits[hover.i]!))} s · pause {sec(splits[hover.i]!.recognitionMs)} · {splits[hover.i]!.moveCount} moves
            </div>
          </div>
        )}
      </div>
      <div className="sa-labels">
        {splits.map((s, i) => {
          const widthPct = (s.endMs - s.startMs) / total * 100;
          const full = stepLabel(s);
          return (
            <span key={`${s.step}-${i}`} style={{ left: `${pos(s.startMs)}%`, width: `${widthPct}%` }} title={full}>
              {fitLabel(full, widthPct / 100 * barPx)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

function InsightItem({ insight }: { insight: { tone: string; title: string; detail: string } }) {
  return (
    <li className={`insight insight-${insight.tone}`}>
      <strong>{insight.title}</strong>
      <p>{insight.detail}</p>
    </li>
  );
}
