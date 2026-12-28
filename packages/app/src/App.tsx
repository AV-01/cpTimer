import { DEFAULT_FEATURES } from './features.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  effectiveMs,
  importCsTimer,
  possibleAverages,
  rollingAverages,
  summarize,
  timeToBeat,
  trimFor,
  type EventId,
  type FinishedSolve,
  type Penalty,
  type CubeFinished,
} from '@cube/timer';
import { analyse, stepAverages, toSolveRecord } from '@cube/coach';
import type { TimedMove } from '@cube/contracts';
import {
  allCubes,
  allLubes,
  allSessions,
  createSession,
  db,
  ensureSession,
  loadSettings,
  newId,
  renameSession,
  deleteSession,
  pruneVideos,
  saveCubes,
  saveLubes,
  saveSessions,
  saveSettings,
  sessionForEvent,
  solvesOf,
  type SessionRow,
  type SolveRow,
} from './data/db.js';
import { download, parseBackup, pickFile, sessionToCsv, toBackup } from './data/backup.js';
import { timerConfigOf, withDefaults, type Settings } from './data/settings.js';
import { eventDef, isLongScramble, supportsCubeInput } from './events.js';
import { CubeTimer, type CubeMode } from './cube/CubeTimer.js';
import { EVENT_SHORTCUTS, INPUT_KEYS, matchesShortcut, type Command } from './commands.js';
import { countsForPersonalBest, newPersonalBests } from './pb.js';
import { resolveScrambleType, scrambleTypesFor } from './scramble/index.js';
import { DEFAULT_APPEARANCE, applyAppearance, themeById, withTheme, type Theme } from './theme/themes.js';
import { applyGlobalTheme, captureTheme, componentsOf, dayNightTheme, isGlobal, undoFor, type Component } from './theme/globalTheme.js';
import { ApplyThemeDialog, SaveThemeDialog } from './components/GlobalThemeDialogs.js';
import { normaliseSounds, playSound, type SoundEvent } from './sound/sounds.js';
import { parseThemeFile } from './theme/themeFile.js';
import { appearanceWithout, installTheme, parseThemePackage, removeTheme, toThemePackage } from './theme/themePackage.js';
import { StorePage } from './components/StorePage.js';
import { useScrambleQueue } from './hooks/useScrambleQueue.js';
import { useTimer } from './hooks/useTimer.js';
import { useWakeLock } from './hooks/useWakeLock.js';
import { TopBar, type ScrambleTypePicker, type View } from './components/TopBar.js';
import { pathFor, useViewRoute } from './hooks/useViewRoute.js';
import { ClockPanel } from './components/ClockPanel.js';
import { TrainerView } from './trainer/TrainerView.js';
import { InsightsView } from './insights/InsightsView.js';
import { CameraPanel } from './camera/CameraPanel.js';
import { cameraCalibrationFor, effectiveCameraId, withCameraCalibration } from './camera/camera-identity.js';
import { desktopBuild } from './components/DesktopReview.js';
import { activeCloudConfig } from './camera/cloud-client.js';
import { DownloadsDialog } from './components/DownloadsDialog.js';
import { recordingAction } from './camera/recording.js';
import { useCamera, useSolveRecorder } from './camera/useCamera.js';
import { useScrambleCheck } from './camera/useScrambleCheck.js';
import { reconstructNote, reconstructProgress, useVideoReconstruct } from './camera/useVideoReconstruct.js';
import { ScrambleBar } from './components/ScrambleBar.js';
import { ScramblePreview } from './components/ScramblePreview.js';
import { TimerDisplay } from './components/TimerDisplay.js';
import { TypedEntry } from './components/TypedEntry.js';
import { StatsPanel } from './components/StatsPanel.js';
import { TimesList } from './components/TimesList.js';
import { Histogram, TrendChart } from './components/Charts.js';
import { SolveDialog } from './components/SolveDialog.js';
import { useSolveRoute } from './hooks/useSolveRoute.js';
import { SettingsDialog, type SettingsTab } from './components/SettingsDialog.js';
import { PovCalibration } from './components/PovCalibration.js';
import { Modal } from './components/Modal.js';
import { CommandPalette } from './components/CommandPalette.js';
import { Wallpaper } from './components/Wallpaper.js';
import { normaliseWallpaper } from './wallpaper/model.js';
import { Toasts, useToasts } from './components/Toasts.js';
import { AskProvider, defaultSessionName, useAskDialog } from './components/AskDialog.js';
import { TimerScreen } from './layout/TimerScreen.js';
import { PanelOptionsDialog } from './components/PanelOptionsDialog.js';
import { PANEL_NAMES, panelName, type Node as LayoutTree } from './layout/model.js';
import { isConfigurable, optionsFor, resetOptions, withOptions, withLegacyFallbacks, type ConfigurablePanel, type ListColumn, type PanelOptionsMap } from './layout/panel-options.js';
import { statsSpecs } from './layout/stats-specs.js';
import { useStacked } from './layout/useStacked.js';
import { activeCubeFor, cubeFieldsOf, useCubes } from './gear/store.js';
import type { CubeRow } from './gear/types.js';
import { CARD_FEATURE, type PanelId } from './layout/model.js';

export function App() {
  const store = useSettingsStore();
  return store ? <TimerApp {...store} /> : null;
}

type UpdateSettings = (patch: Partial<Settings>) => void;

/** Settings loaded from IndexedDB, saved on every change. */
function useSettingsStore(): { settings: Settings; update: UpdateSettings } | null {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => void loadSettings().then(setSettings), []);
  const update = useCallback<UpdateSettings>((patch) => {
    setSettings((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      void saveSettings(next);
      return next;
    });
  }, []);
  return settings && { settings, update };
}

function usePrefersDark(): boolean {
  const query = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
  const [dark, setDark] = useState(query?.matches ?? true);
  useEffect(() => {
    if (!query) return;
    const on = (e: MediaQueryListEvent) => setDark(e.matches);
    query.addEventListener('change', on);
    return () => query.removeEventListener('change', on);
  }, [query?.media]); // eslint-disable-line react-hooks/exhaustive-deps
  return dark;
}

function TimerApp({ settings, update }: { settings: Settings; update: UpdateSettings }) {
  const sessions = useLiveQuery(() => db.sessions.orderBy('createdAt').toArray(), []);
  const session = sessions?.find((s) => s.id === settings.currentSessionId) ?? sessions?.[0];

  useEffect(() => {
    if (sessions?.length === 0) void ensureSession();
  }, [sessions]);

  // Day and night themes: the theme for the system's current light or dark setting, applied for display only.
  const prefersDark = usePrefersDark();
  const shownAppearance = useMemo(() => {
    const id = dayNightTheme(settings, prefersDark);
    return id && id !== settings.appearance.themeId ? withTheme(settings.appearance, themeById(id, settings.installedThemes)) : settings.appearance;
  }, [settings, prefersDark]);
  useEffect(() => applyAppearance(shownAppearance, settings.installedThemes), [shownAppearance, settings.installedThemes]);
  // Videos of solves deleted in an earlier visit.
  useEffect(() => void pruneVideos(), []);

  if (!sessions || !session) return null;
  return <Workspace settings={settings} update={update} sessions={sessions} session={session} />;
}

interface WorkspaceProps {
  settings: Settings;
  update: UpdateSettings;
  sessions: SessionRow[];
  session: SessionRow;
}

function Workspace({ settings, update, sessions, session }: WorkspaceProps) {
  const event = session.event;
  const storedSolves = useLiveQuery(() => solvesOf(session.id), [session.id]);
  // Penalty edits show at once; the stored copy catches up when the database query re-runs.
  const [penaltyEdits, setPenaltyEdits] = useState<Readonly<Record<string, Penalty>>>({});
  // The same for a solve's cube (null = cleared).
  const [cubeEdits, setCubeEdits] = useState<Readonly<Record<string, CubeRow | null>>>({});
  const solves = useMemo(() => {
    const stored = storedSolves ?? [];
    if (Object.keys(penaltyEdits).length === 0 && Object.keys(cubeEdits).length === 0) return stored;
    return stored.map((s) => {
      let out = s;
      if (penaltyEdits[s.id] !== undefined) out = { ...out, penalty: penaltyEdits[s.id]! };
      const cube = cubeEdits[s.id];
      if (cube !== undefined) {
        const { cubeId: _a, cubeSetup: _b, ...rest } = out;
        out = { ...rest, ...cubeFieldsOf(cube ?? undefined) };
      }
      return out;
    });
  }, [storedSolves, penaltyEdits, cubeEdits]);
  useEffect(() => {
    if (!storedSolves) return;
    setCubeEdits((edits) => {
      const settled = Object.keys(edits).filter(
        (id) => storedSolves.find((s) => s.id === id)?.cubeId === (edits[id]?.id ?? undefined),
      );
      if (settled.length === 0) return edits;
      const next = { ...edits };
      for (const id of settled) delete next[id];
      return next;
    });
  }, [storedSolves]);
  useEffect(() => {
    if (!storedSolves) return;
    setPenaltyEdits((edits) => {
      const settled = Object.keys(edits).filter((id) => storedSolves.find((s) => s.id === id)?.penalty === edits[id]);
      if (settled.length === 0) return edits;
      const next = { ...edits };
      for (const id of settled) delete next[id];
      return next;
    });
  }, [storedSolves]);
  const scrambleType = resolveScrambleType(event, settings.scrambleType?.[event]);
  const queue = useScrambleQueue(event, scrambleType);
  const redoType = useRef<{ scramble: string; type: string | undefined } | null>(null);
  const setScrambleType = useCallback(
    (id: string) => update({ scrambleType: { ...settings.scrambleType, [event]: id } }),
    [update, settings.scrambleType, event],
  );
  // Shown even when WCA is the only type, as csTimer always shows its type picker.
  const scrambleTypePicker = useMemo((): ScrambleTypePicker | undefined => {
    const types = scrambleTypesFor(event);
    const current = types.find((t) => t.id === scrambleType) ?? types[0];
    if (!current) return undefined;
    return {
      value: current.id,
      options: types.map((t) => ({ value: t.id, label: t.label, group: t.group, hint: t.description })),
      onChange: setScrambleType,
      title: `Scramble type: ${current.label}. ${current.description}`,
    };
  }, [event, scrambleType, setScrambleType]);
  const { toasts, show, dismiss } = useToasts();
  const { ask, node: askNode } = useAskDialog();

  // ---- global themes ---------------------------------------------------------
  const [applying, setApplying] = useState<Theme | null>(null);
  const [savingTheme, setSavingTheme] = useState(false);
  const applyTheme = useCallback(
    (theme: Theme, chosen: readonly Component[]) => {
      const patch = applyGlobalTheme(settings, theme, chosen);
      const undo = undoFor(settings, patch);
      update(patch);
      show({ message: `${theme.name} applied`, action: { label: 'Undo', run: () => update(undo) } });
    },
    [settings, update, show],
  );
  /** Picking a theme: a colours-and-fonts one applies at once (with Undo); a global one asks what to apply. */
  const pickTheme = useCallback(
    (theme: Theme) => (isGlobal(theme) ? setApplying(theme) : applyTheme(theme, componentsOf(theme))),
    [applyTheme],
  );
  const sounds = useMemo(() => normaliseSounds(settings.sounds), [settings.sounds]);
  const sound = useCallback((e: SoundEvent) => playSound(sounds, e), [sounds]);

  const [openId, setOpenId] = useSolveRoute();
  const [desktopPendingReview, setDesktopPendingReview] = useState<string | null>(null);
  useEffect(() => {
    if (!desktopPendingReview || !solves.some(solve => solve.id === desktopPendingReview)) return;
    setDesktopPendingReview(null);
    setOpenId(desktopPendingReview);
  }, [desktopPendingReview, solves, setOpenId]);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [povScramble, setPovScramble] = useState<string | null>(null);
  const calibratingPov = povScramble !== null;
  const [paletteOpen, setPaletteOpen] = useState(false);
  const cubes = useCubes();
  const eventCubes = useMemo(() => cubes.filter((c) => c.event === event && !c.archived), [cubes, event]);
  const activeCube = activeCubeFor(settings, event, cubes);
  const [view, setView] = useViewRoute();
  const [burst, setBurst] = useState(0);
  const stacked = useStacked();
  const [editingLayout, setEditingLayout] = useState(false);
  // The layout only applies to the timer view on a screen wide enough not to stack.
  const layoutEditing = editingLayout && view === 'timer' && !stacked;
  useEffect(() => {
    if (view !== 'timer') setEditingLayout(false);
  }, [view]);
  // Editing blocks the timer and the shortcuts exactly as a dialog does.
  const [configuring, setConfiguring] = useState<ConfigurablePanel | null>(null);
  const modalOpen = configuring !== null || openId !== null || settingsTab !== null || downloadsOpen || calibratingPov || paletteOpen || layoutEditing || applying !== null || savingTheme;

  const wallpaper = useMemo(() => normaliseWallpaper(settings.wallpaper), [settings.wallpaper]);
  const features = settings.features;
  const decimals = settings.decimals;
  const config = useMemo(() => timerConfigOf(settings, event), [settings, event]);

  useWakeLock(features.wakeLock);

  // ---- solves ---------------------------------------------------------------

  const addSolve = useCallback(
    (row: Omit<SolveRow, 'id' | 'sessionId' | 'finishedAt'>, timed = false) => {
      const redo = redoType.current;
      const type = redo && redo.scramble === row.scramble ? redo.type : scrambleType;
      redoType.current = null;
      const solve: SolveRow = {
        ...cubeFieldsOf(activeCube),
        ...row,
        ...(type && type !== 'wca' && { scrambleType: type }),
        id: newId(),
        sessionId: session.id,
        finishedAt: Date.now(),
      };
      void db.solves.add(solve);
      const wantPb = features.pbCelebration || (timed && sounds.enabled);
      const pbs = wantPb && countsForPersonalBest(solve) ? newPersonalBests(solves.filter(countsForPersonalBest), solve) : [];
      // A timed finish beeps: the PB fanfare when it is one, else the stop sound.
      if (timed) sound(pbs.length ? 'personal-best' : 'timer-stop');
      if (pbs.length && features.pbCelebration) {
        setBurst((n) => n + 1);
        show({ message: `New PB ${pbs.join(' + ')}!`, tone: 'celebrate' });
      }
      queue.next();
      return solve.id;
    },
    [session.id, solves, features.pbCelebration, queue, show, activeCube, scrambleType, sounds.enabled, sound],
  );

  // ---- camera ---------------------------------------------------------------

  // The panel is built in; only opening the camera requires the user's action.
  const cameraActive = features.camera;
  const setCameraActive = useCallback((active: boolean) =>
    update({ features: { ...features, camera: active } }), [features, update]);
  const cameraBlocked =
    settings.inputMode !== 'timer'
      ? 'The camera films solves timed with the spacebar or touch. Switch input back to the timer to use it.'
      : view !== 'timer'
        ? 'The camera is off outside the timer.'
        : null;
  const camera = useCamera(cameraActive && cameraBlocked === null, settings.cameraId);
  const cameraPanelOptions = optionsFor('camera', settings.panelOptions);
  const effectiveDeviceId = effectiveCameraId(camera.stream, settings.cameraId);
  const activePovCalibration = cameraCalibrationFor(settings, effectiveDeviceId);
  const cameraVideo = useRef<HTMLVideoElement | null>(null);
  const recorder = useSolveRecorder(camera.stream, cameraVideo);
  const videoRecon = useVideoReconstruct();
  const reconstructApplies = event === '333' && settings.inputMode === 'timer';
  const reconstructOn = reconstructApplies && settings.videoReconstruct !== false;

  const onFinish = useCallback(
    (finished: FinishedSolve) => {
      const scramble = queue.scramble ?? '';
      const id = addSolve({
        ...finished.result,
        scramble,
        povTransform: activePovCalibration?.transform ?? null,
        ...(finished.inspectionMs !== null && { inspectionMs: Math.round(finished.inspectionMs) }),
      }, true);
      if (desktopBuild && event === '333' && camera.stream) setDesktopPendingReview(id);
      void recorder.finish(id, finished).then((saved) => {
        if (!reconstructOn) return;
        if (!saved) videoRecon.report(id, 'the solve was not filmed (no recording was running)');
        else if (!scramble) videoRecon.report(id, 'the solve has no scramble');
        else if (finished.result.penalty === 'DNF') videoRecon.report(id, 'DNF solves are skipped');
        else videoRecon.enqueue(id, scramble);
      });
    },
    [addSolve, queue.scramble, recorder, reconstructOn, videoRecon, camera.stream, event, activePovCalibration],
  );

  const setPenalty = useCallback(
    (solve: SolveRow, penalty: Penalty) => {
      if (solve.penalty === penalty) return;
      const write = (p: Penalty) => {
        setPenaltyEdits((e) => ({ ...e, [solve.id]: p }));
        void db.solves.update(solve.id, { penalty: p });
      };
      write(penalty);
      show({ message: `Solve marked ${penalty}`, action: { label: 'Undo', run: () => write(solve.penalty) } });
    },
    [show],
  );

  const setSolveCube = useCallback(
    (solve: SolveRow, cube: CubeRow | undefined) => {
      if (solve.cubeId === cube?.id) return;
      setCubeEdits((e) => ({ ...e, [solve.id]: cube ?? null }));
      void db.solves.update(solve.id, { cubeId: cube?.id, cubeSetup: cube && cubeFieldsOf(cube).cubeSetup });
    },
    [],
  );

  const openCubePicker = useCallback(() => setSettingsTab('cubes'), []);

  const deleteSolve = useCallback(
    (solve: SolveRow) => {
      void db.solves.delete(solve.id);
      show({ message: 'Solve deleted', action: { label: 'Undo', run: () => void db.solves.put(solve) } });
    },
    [show],
  );

  const redoSolve = useCallback(
    (solve: SolveRow) => {
      deleteSolve(solve);
      if (solve.scramble) queue.setCustom([solve.scramble]);
      // The redone solve keeps its type (switching the menu would drop the queued scramble).
      redoType.current = solve.scramble ? { scramble: solve.scramble, type: solve.scrambleType } : null;
    },
    [deleteSolve, queue],
  );

  const copyScramble = useCallback(
    (solve: SolveRow) => {
      void navigator.clipboard.writeText(solve.scramble).then(() => show({ message: 'Scramble copied' }));
    },
    [show],
  );

  const onCallout = useCallback(
    (ms: number) => {
      if (ms === 8000 || ms === 12000) sound(ms === 8000 ? 'inspection-8s' : 'inspection-12s');
      if (!features.voiceCallouts || !('speechSynthesis' in window)) return;
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(`${ms / 1000} seconds`));
    },
    [features.voiceCallouts, sound],
  );

  // A virtual or smart cube times itself from moves, on 3x3 events only.
  const cubeMode: CubeMode | null =
    (settings.inputMode === 'virtual' || settings.inputMode === 'smartcube') && supportsCubeInput(event)
      ? settings.inputMode
      : null;
  const usesCube = settings.inputMode === 'virtual' || settings.inputMode === 'smartcube';
  const [cubeSolving, setCubeSolving] = useState(false);

  const onCubeFinish = useCallback(
    (finished: CubeFinished, source: CubeMode) =>
      addSolve({
        ...finished.result,
        scramble: queue.scramble ?? '',
        ...(finished.inspectionMs !== null && { inspectionMs: Math.round(finished.inspectionMs) }),
        reconstruction: { source, moves: finished.moves },
      }, true),
    [addSolve, queue.scramble],
  );

  const timer = useTimer({
    config,
    onFinish,
    onCallout,
    disabled: modalOpen || view !== 'timer' || settings.inputMode !== 'timer',
  });
  // Start filming at inspection (or the hold), throw away cancelled attempts.
  const lastPhase = useRef(timer.state.phase);
  useEffect(() => {
    const prev = lastPhase.current;
    const next = timer.state.phase;
    lastPhase.current = next;
    if (prev === next) return;
    if (next === 'running') sound('timer-start');
    const action = recordingAction(prev, next, recorder.isRecording());
    if (action === 'start') recorder.start();
    else if (action === 'discard') recorder.discard();
  }, [timer.state.phase, recorder, sound]);

  const focused = timer.state.phase !== 'idle' || (cubeMode !== null && cubeSolving);
  // Scramble check: 3x3 only, before the solve (idle or inspecting), with the camera on.
  const checkApplies = event === '333' && settings.inputMode === 'timer';
  const checkPhase = timer.state.phase === 'idle' || timer.state.phase === 'inspecting';
  const checkEnabled = checkApplies && Boolean(settings.scrambleCheck) && checkPhase && !calibratingPov;
  const previewFollowEnabled = features.preview && optionsFor('preview', withLegacyFallbacks(settings.panelOptions, settings)).mode === '3D' && optionsFor('preview', withLegacyFallbacks(settings.panelOptions, settings)).follow;
  const cameraFollowEnabled = features.camera && cameraPanelOptions.followCube;
  const scrambleCheck = useScrambleCheck(camera.stream, queue.scramble ?? null, checkEnabled, cameraFollowEnabled || previewFollowEnabled);

  // Step averages over the session's solves that have moves, for the solve view.
  const sessionSteps = useMemo(
    () =>
      stepAverages(
        solves.flatMap((s) =>
          s.reconstruction ? [analyse(toSolveRecord({ ...s, reconstruction: s.reconstruction }))] : [],
        ),
      ),
    [solves],
  );

  // ---- stats ----------------------------------------------------------------

  const statsOptions = useMemo(() => optionsFor('stats', settings.panelOptions), [settings.panelOptions]);
  const trendOptions = useMemo(() => optionsFor('trend', settings.panelOptions), [settings.panelOptions]);
  const histogramOptions = useMemo(() => optionsFor('histogram', settings.panelOptions), [settings.panelOptions]);
  const clockOptions = useMemo(() => optionsFor('clock', settings.panelOptions), [settings.panelOptions]);
  const timesOptions = useMemo(() => optionsFor('times', settings.panelOptions), [settings.panelOptions]);
  const previewOptions = useMemo(
    () => optionsFor('preview', withLegacyFallbacks(settings.panelOptions, settings)),
    [settings],
  );
  const timerOptions = useMemo(() => optionsFor('timer', withLegacyFallbacks(settings.panelOptions, settings)), [settings]);
  const summary = useMemo(() => summarize(solves, statsSpecs(statsOptions)), [solves, statsOptions]);
  const ao100 = useMemo(() => rollingAverages(solves, 100), [solves]);
  // Edits compose: each starts from the newest options, not the copy this render closed over.
  const panelOptionsRef = useRef(settings.panelOptions);
  panelOptionsRef.current = settings.panelOptions;
  const updatePanelOptions = useCallback(
    (fn: (cur: Settings['panelOptions']) => Settings['panelOptions']) => {
      const next = fn(panelOptionsRef.current);
      panelOptionsRef.current = next;
      update({ panelOptions: next });
    },
    [update],
  );
  const configure = useCallback((id: PanelId) => isConfigurable(id) && setConfiguring(id), []);
  // The times list's columns (any of mo3..ao1000), each computed once per change of the solves.
  const listRolling = useMemo(() => {
    const cache = new Map<string, number[]>();
    return (column: Exclude<ListColumn, 'none'>): number[] => {
      let values = cache.get(column);
      if (!values) {
        const n = Number(column.slice(2));
        values = rollingAverages(solves, n, column.startsWith('mo') ? 0 : trimFor(n));
        cache.set(column, values);
      }
      return values;
    };
  }, [solves]);
  const listSummary = useMemo(
    () => ({
      solved: summary.solved,
      count: summary.count,
      mean: summary.mean,
      sum: solves.reduce((t, s) => (s.penalty === 'DNF' ? t : t + effectiveMs(s)), 0),
    }),
    [summary, solves],
  );
  // csTimer's labels under the clock: the times list's two averages at the latest solve, and the change from the previous solve.
  const timerAverages = useMemo(
    () =>
      [timesOptions.column1, timesOptions.column2]
        .filter((c): c is Exclude<ListColumn, 'none'> => c !== 'none')
        .map((c) => ({ label: c, value: listRolling(c).at(-1) ?? NaN })),
    [timesOptions.column1, timesOptions.column2, listRolling],
  );
  const timerDiff = useMemo(() => {
    const [prev, cur] = solves.slice(-2);
    if (!prev || !cur || prev.penalty === 'DNF' || cur.penalty === 'DNF') return null;
    return effectiveMs(cur) - effectiveMs(prev);
  }, [solves]);
  const ao5 = useMemo(() => rollingAverages(solves, 5), [solves]);
  const ao12 = useMemo(() => rollingAverages(solves, 12), [solves]);
  const last = solves.at(-1) ?? null;
  const outlook = useMemo(() => {
    if (!features.bpa) return null;
    const possible = possibleAverages(solves, 5);
    return possible && { bpa: possible.best, wpa: possible.worst, toBeat: timeToBeat(solves, 5) };
  }, [solves, features.bpa]);

  // ---- sessions and events -------------------------------------------------

  const selectSession = useCallback((id: string) => update({ currentSessionId: id }), [update]);

  const switchEvent = useCallback(
    async (next: EventId) => {
      const s = await sessionForEvent(next, eventDef(next).name);
      selectSession(s.id);
      // The picker in the top bar already shows the new event, and on Insights the toast would cover the page.
      if (view !== 'insights') show({ message: `Switched to ${eventDef(next).name} · ${s.name}` });
    },
    [selectSession, show, view],
  );

  const newSession = useCallback(async () => {
    const names = sessions.filter((s) => s.event === event).map((s) => s.name);
    const name = await ask.text({
      title: `New ${eventDef(event).name} session`,
      label: 'Session name',
      hint: `Solves in this session are timed as ${eventDef(event).name}.`,
      initial: defaultSessionName(eventDef(event).short, names),
      confirmLabel: 'Create',
    });
    if (name) selectSession((await createSession(name, event)).id);
  }, [sessions, event, selectSession, ask]);

  const rename = useCallback(async () => {
    const name = await ask.text({ title: 'Rename session', label: 'Session name', initial: session.name, confirmLabel: 'Rename' });
    if (name) void renameSession(session.id, name);
  }, [session, ask]);

  const removeSession = useCallback(async () => {
    const yes = await ask.confirm({
      title: 'Delete session',
      message: `Delete "${session.name}" and its ${solves.length} solves? This cannot be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!yes) return;
    const other = sessions.find((s) => s.id !== session.id);
    await deleteSession(session.id);
    if (other) selectSession(other.id);
    else await ensureSession();
  }, [session, sessions, solves.length, selectSession, ask]);

  // ---- data -----------------------------------------------------------------

  const dataActions = useMemo(
    () => ({
      exportBackup: async () => {
        const backup = toBackup(await allSessions(), settings, Date.now(), await allCubes(), await allLubes());
        download(
          `cube-timer-backup-${new Date().toISOString().slice(0, 10)}.json`,
          JSON.stringify(backup),
          'application/json',
        );
      },
      importBackup: async () => {
        const file = await pickFile('.json,application/json');
        if (!file) return;
        try {
          const backup = parseBackup(await file.text());
          const n = backup.sessions.length;
          const what = n === 1 ? `the session "${backup.sessions[0]!.name}"` : `${n} sessions`;
          const andSettings = backup.settings ? ' and your settings' : '';
          const yes = await ask.confirm({
            title: 'Restore backup',
            message: `Restore ${what}${andSettings}? Solves with the same id are overwritten.`,
            confirmLabel: 'Restore',
          });
          if (!yes) return;
          await saveSessions(backup.sessions);
          if (backup.lubes) await saveLubes(backup.lubes);
          if (backup.cubes) await saveCubes(backup.cubes);
          if (backup.settings) update(withDefaults(backup.settings));
          if (n === 1) selectSession(backup.sessions[0]!.id);
          show({ message: `Restored ${what}` });
        } catch (e) {
          show({ message: `Restore failed: ${(e as Error).message}` });
        }
      },
      importCsTimer: async () => {
        const file = await pickFile('.txt,.json,text/plain,application/json');
        if (!file) return;
        try {
          const { sessions: imported, skipped } = importCsTimer(await file.text(), newId);
          await saveSessions(imported);
          const count = imported.reduce((n, s) => n + s.solves.length, 0);
          show({ message: `Imported ${count} solves${skipped.length ? `, skipped ${skipped.length}` : ''}` });
          if (imported[0]) selectSession(imported[0].id);
        } catch (e) {
          show({ message: `Import failed: ${(e as Error).message}` });
        }
      },
      exportCsv: () => {
        const csv = sessionToCsv({ ...session, solves });
        download(`${session.name.replace(/[^\w-]+/g, '_')}.csv`, csv, 'text/csv');
      },
      saveTheme: () => setSavingTheme(true),
      exportTheme: () => {
        // A theme package: the full colours, so it installs anywhere, not just where this theme is built in.
        const theme = themeById(settings.appearance.themeId, settings.installedThemes);
        const pkg = toThemePackage(theme, settings.appearance, 'my-theme', `My ${theme.name}`);
        download('cube-timer-theme.json', JSON.stringify(pkg, null, 2), 'application/json');
      },
      importTheme: async () => {
        const file = await pickFile('.json,application/json');
        if (!file) return;
        const raw = await file.text();
        try {
          const data = JSON.parse(raw) as { version?: unknown };
          if (data?.version === 2 || data?.version === 3) {
            // A package: install it (or update the copy already installed), then apply it as any theme is.
            const pkg = parseThemePackage(data);
            const installedThemes = installTheme(settings.installedThemes ?? [], pkg);
            const theme = installedThemes.find((t) => t.packageId === pkg.id)!;
            update({ installedThemes });
            setSettingsTab(null);
            pickTheme(theme);
            return;
          }
          const theme = parseThemeFile(raw);
          update({ appearance: theme.appearance });
          show({ message: `Theme "${theme.name}" applied` });
        } catch (e) {
          show({ message: `Theme import failed: ${(e as Error).message}` });
        }
      },
    }),
    [settings, session, solves, update, show, selectSession, pickTheme],
  );

  // ---- panels on the timer screen -------------------------------------------

  const hiddenPanels = settings.hiddenPanels ?? [];
  // The cards are the optional features; scramble, statistics and times are listed in the settings.
  const setPanelShown = useCallback(
    (id: PanelId, shown: boolean) => {
      const feature = CARD_FEATURE[id];
      if (feature) update({ features: { ...settings.features, [feature]: shown } });
      else if (id !== 'timer') {
        const rest = hiddenPanels.filter((h) => h !== id);
        update({ hiddenPanels: shown ? rest : [...rest, id] });
      }
    },
    [update, settings.features, hiddenPanels],
  );
  const layoutSnapshot = useCallback(
    () => ({ layout: settings.layout ?? null, hiddenPanels, features: settings.features }),
    [settings.layout, settings.features, hiddenPanels],
  );
  const resetLayout = useCallback(() => {
    const before = layoutSnapshot();
    const features = { ...settings.features };
    for (const [id, feature] of Object.entries(CARD_FEATURE)) if (feature && id !== 'camera' && id !== 'clock') features[feature] = DEFAULT_FEATURES[feature];
    update({ layout: null, hiddenPanels: [], features });
    show({ message: 'Layout back to defaults', action: { label: 'Undo', run: () => update(before) } });
  }, [update, settings.features, layoutSnapshot, show]);
  // Removing a panel (or a spacer, which only lives in the tree) can be undone, as in Plasma.
  const removePanelUndoable = useCallback(
    (id: PanelId, layout?: LayoutTree) => {
      const before = layoutSnapshot();
      if (layout) update({ layout });
      else setPanelShown(id, false);
      show({ message: `${panelName(id)} removed`, action: { label: 'Undo', run: () => update(before) } });
    },
    [layoutSnapshot, setPanelShown, update, show],
  );

  // ---- commands and shortcuts ----------------------------------------------

  const commands = useMemo<Command[]>(() => {
    const onScreen: Record<ConfigurablePanel, boolean> = {
      timer: true,
      camera: true,
      stats: !hiddenPanels.includes('stats'),
      times: !hiddenPanels.includes('times'),
      trend: !!features.chart,
      histogram: !!features.histogram,
      preview: !!features.preview,
      clock: !!features.clock,
    };
    const configureCommands: Command[] = (Object.keys(onScreen) as ConfigurablePanel[])
      .filter((id) => onScreen[id])
      .map((id) => ({ id: `configure-${id}`, section: 'View', title: `Configure ${PANEL_NAMES[id]}`, run: () => setConfiguring(id) }));
    // csTimer's Alt+Up / Alt+Down: the previous or next session of this event.
    const ownSessions = sessions.filter((s) => s.event === event);
    const at = ownSessions.findIndex((s) => s.id === session.id);
    const sessionStepCommands: Command[] = [
      { id: 'prev-session', section: 'Session', title: 'Previous session', shortcut: 'Alt+ArrowUp', enabled: at > 0, run: () => selectSession(ownSessions[at - 1]!.id) },
      { id: 'next-session', section: 'Session', title: 'Next session', shortcut: 'Alt+ArrowDown', enabled: at >= 0 && at < ownSessions.length - 1, run: () => selectSession(ownSessions[at + 1]!.id) },
    ];
    const toggle = (id: keyof Settings['features']) => () =>
      update({ features: { ...settings.features, [id]: !settings.features[id] } });
    return [
      {
        id: 'ok',
        section: 'Solve',
        title: 'Last solve: no penalty',
        shortcut: 'Ctrl+1',
        enabled: !!last,
        run: () => last && setPenalty(last, 'OK'),
      },
      {
        id: 'plus2',
        section: 'Solve',
        title: 'Last solve: +2',
        shortcut: 'Ctrl+2',
        enabled: !!last,
        run: () => last && setPenalty(last, '+2'),
      },
      {
        id: 'dnf',
        section: 'Solve',
        title: 'Last solve: DNF',
        shortcut: 'Ctrl+3',
        enabled: !!last,
        run: () => last && setPenalty(last, 'DNF'),
      },
      {
        id: 'delete-last',
        section: 'Solve',
        title: 'Delete last solve',
        shortcut: 'Alt+Z',
        enabled: !!last,
        run: () => last && deleteSolve(last),
      },
      // csTimer binds both.
      { id: 'delete-last-ctrl', section: 'Solve', title: 'Delete last solve', shortcut: 'Ctrl+Z', hidden: true, enabled: !!last, run: () => last && deleteSolve(last) },
      {
        id: 'open-last',
        section: 'Solve',
        title: 'Open last solve',
        shortcut: 'Alt+O',
        enabled: !!last,
        run: () => setOpenId(solves[solves.length - 1]?.id ?? null),
      },
      { id: 'next-scramble', section: 'Scramble', title: 'Next scramble', shortcut: 'Alt+ArrowRight', run: queue.next },
      {
        id: 'prev-scramble',
        section: 'Scramble',
        title: 'Previous scramble',
        shortcut: 'Alt+ArrowLeft',
        enabled: queue.canGoBack,
        run: queue.previous,
      },
      {
        id: 'copy-scramble',
        section: 'Scramble',
        title: 'Copy scramble',
        shortcut: 'Alt+Shift+C',
        run: () => queue.scramble && void navigator.clipboard.writeText(queue.scramble),
      },
      ...scrambleTypesFor(event).map((t): Command => ({
        id: `scramble-type-${t.id}`,
        section: 'Scramble',
        title: `Scramble type: ${t.label}`,
        enabled: t.id !== scrambleType,
        run: () => setScrambleType(t.id),
      })),
      { id: 'new-session', section: 'Session', title: 'New session', shortcut: 'Alt+N', run: () => void newSession() },
      ...sessionStepCommands,
      { id: 'rename-session', section: 'Session', title: 'Rename session', run: () => void rename() },
      { id: 'delete-session', section: 'Session', title: 'Delete session', run: () => void removeSession() },
      ...sessions
        .filter((s) => s.event === event && s.id !== session.id)
        .map((s): Command => ({
          id: `session-${s.id}`,
          section: 'Session',
          title: `Switch to ${s.name}`,
          run: () => selectSession(s.id),
        })),
      // csTimer's event keys: Alt+1 Square-1, Alt+2…7 the cubes, Alt+C/M/P/S the other puzzles.
      ...EVENT_SHORTCUTS.filter(([, id]) => id !== event).map(([key, id]): Command => ({
        id: `event-${id}`,
        section: 'Session',
        title: `Switch to ${eventDef(id).name}`,
        shortcut: `Alt+${key}`,
        run: () => void switchEvent(id),
      })),
      // csTimer's input keys: Ctrl+Alt+T timer, Ctrl+Alt+I typing, Ctrl+Alt+V virtual cube, Ctrl+Alt+G smart cube.
      ...INPUT_KEYS.filter(([, mode]) => mode !== settings.inputMode).map(([key, mode, name]): Command => ({
        id: `input-${mode}`,
        section: 'View',
        title: `Input: ${name}`,
        shortcut: `Ctrl+Alt+${key}`,
        run: () => update({ inputMode: mode }),
      })),
      {
        id: 'typing-cstimer',
        section: 'View',
        title: settings.inputMode === 'typing' ? 'Use the timer' : 'Type times in',
        shortcut: 'Alt+I',
        hidden: true,
        run: () => update({ inputMode: settings.inputMode === 'typing' ? 'timer' : 'typing' }),
      },
      {
        id: 'typing',
        section: 'View',
        title: settings.inputMode === 'typing' ? 'Use the timer' : 'Type times in',
        shortcut: 'Alt+T',
        run: () => update({ inputMode: settings.inputMode === 'typing' ? 'timer' : 'typing' }),
      },
      {
        id: 'trainer',
        section: 'View',
        title: view === 'trainer' ? 'Back to the timer' : 'Open the F2L / OLL / PLL trainer',
        shortcut: 'Alt+R',
        run: () => setView(view === 'trainer' ? 'timer' : 'trainer'),
      },
      {
        id: 'insights',
        section: 'View',
        title: view === 'insights' ? 'Back to the timer' : 'Open your profile and insights',
        shortcut: 'Alt+Shift+P',
        run: () => setView(view === 'insights' ? 'timer' : 'insights'),
      },
      {
        id: 'virtual',
        section: 'View',
        title: settings.inputMode === 'virtual' ? 'Use the timer' : 'Solve on the virtual cube',
        shortcut: 'Alt+V',
        run: () => update({ inputMode: settings.inputMode === 'virtual' ? 'timer' : 'virtual' }),
      },
      {
        id: 'smartcube',
        section: 'View',
        title: settings.inputMode === 'smartcube' ? 'Use the timer' : 'Use a smart cube',
        run: () => update({ inputMode: settings.inputMode === 'smartcube' ? 'timer' : 'smartcube' }),
      },
      {
        id: 'inspection',
        section: 'View',
        title: settings.inspection ? 'Turn inspection off' : 'Turn inspection on',
        shortcut: 'Alt+Shift+I',
        run: () => update({ inspection: !settings.inspection }),
      },
      {
        id: 'edit-layout',
        section: 'View',
        title: layoutEditing ? 'Finish editing the layout' : 'Edit layout',
        enabled: view === 'timer' && !stacked,
        run: () => setEditingLayout(!layoutEditing),
      },
      { id: 'preview', section: 'View', title: 'Toggle scramble preview', run: toggle('preview') },
      { id: 'chart', section: 'View', title: 'Toggle trend chart', run: toggle('chart') },
      { id: 'cube', section: 'Session', title: 'Choose cube', shortcut: 'U', run: openCubePicker },
      ...configureCommands,
      { id: 'downloads', section: 'View', title: 'Apps & downloads', run: () => setDownloadsOpen(true) },
      { id: 'settings', section: 'View', title: 'Settings', shortcut: 'Mod+,', run: () => setSettingsTab('timer') },
      { id: 'appearance', section: 'View', title: 'Themes and fonts', run: () => setSettingsTab('appearance') },
      { id: 'wallpaper', section: 'View', title: 'Wallpaper settings', run: () => setSettingsTab('appearance') },
      { id: 'plugins', section: 'View', title: 'Plugins', run: () => setSettingsTab('plugins') },
      { id: 'store', section: 'View', title: view === 'store' ? 'Back to the timer' : 'Themes store', run: () => setView(view === 'store' ? 'timer' : 'store') },
      { id: 'backup', section: 'Data', title: 'Export full backup', run: () => void dataActions.exportBackup() },
      { id: 'restore', section: 'Data', title: 'Restore backup', run: () => void dataActions.importBackup() },
      { id: 'csv', section: 'Data', title: 'Export session as CSV', run: dataActions.exportCsv },
      { id: 'cstimer', section: 'Data', title: 'Import from csTimer', run: () => void dataActions.importCsTimer() },
    ];
  }, [
    view,
    stacked,
    layoutEditing,
    last,
    solves.length,
    queue,
    sessions,
    session,
    event,
    settings,
    update,
    setPenalty,
    openCubePicker,
    deleteSolve,
    newSession,
    rename,
    removeSession,
    selectSession,
    switchEvent,
    dataActions,
  ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchesShortcut(e, 'Mod+K')) {
        e.preventDefault();
        setPaletteOpen((o) => !o);
        return;
      }
      // A key something else already handled (a virtual-cube move in a trainer drill) is not a shortcut.
      if (e.defaultPrevented || modalOpen || timer.state.phase !== 'idle' || focused) return;
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable]')) return;
      const command = commands.find((c) => c.shortcut && c.enabled !== false && matchesShortcut(e, c.shortcut));
      // Solve, scramble, session and data shortcuts act on the timer's session: on other pages only
      // the View ones (pages, settings) work, so a key never changes something you cannot see.
      if (command && (view === 'timer' || command.section === 'View')) {
        e.preventDefault();
        command.run();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [commands, modalOpen, timer.state.phase, focused, view]);

  // ---- render ---------------------------------------------------------------

  const openSolve = openId === null ? -1 : solves.findIndex((s) => s.id === openId);
  const opened = openSolve < 0 ? null : (solves[openSolve] ?? null);
  const setOpenSolve = (index: number) => setOpenId(solves[index]?.id ?? null);
  // The open solve was deleted (or the session changed): close the dialog.
  useEffect(() => {
    // (wait for the session's solves to load: after a reload the address names a solve before they arrive)
    if (openId !== null && openSolve < 0 && storedSolves !== undefined) setOpenId(null);
  }, [openId, openSolve, storedSolves, setOpenId]);

  return (
    <div className={focused ? 'app focused' : 'app'}>
      <Wallpaper wallpaper={wallpaper} paused={focused} reducedMotion={settings.appearance.reducedMotion} />
      <TopBar
        event={event}
        sessions={sessions}
        current={session}
        onEvent={(e) => void switchEvent(e)}
        onSession={selectSession}
        onNewSession={() => void newSession()}
        onRenameSession={() => void rename()}
        onDeleteSession={() => void removeSession()}

        scrambleType={view === 'timer' ? scrambleTypePicker : undefined}
        pickers={view === 'timer'}
        onPalette={() => setPaletteOpen(true)}
        onTrainer={() => setView(view === 'trainer' ? 'timer' : 'trainer')}
        trainerActive={view === 'trainer'}
        onDownloads={() => setDownloadsOpen(true)}
        onSettings={() => setSettingsTab('timer')}
        onAppearance={() => setSettingsTab('appearance')}
        homeHref={pathFor('timer')}
        layoutEditing={view === 'timer' && !stacked ? layoutEditing : undefined}
        onEditLayout={() => setEditingLayout(!layoutEditing)}
      />

      {view === 'store' ? (
        <StorePage
          installed={settings.installedThemes ?? []}
          activeThemeId={settings.appearance.themeId}
          onInstall={(pkg) => {
            const installedThemes = installTheme(settings.installedThemes ?? [], pkg);
            const theme = installedThemes.find((t) => t.packageId === pkg.id)!;
            update({ installedThemes });
            // Updating the theme in use: offer its new parts straight away (its Use button reads In use).
            if (settings.appearance.themeId === theme.id) pickTheme(theme);
            else show({ message: `${pkg.name} downloaded. Press Use to switch to it.` });
          }}
          onUse={(id) => pickTheme(themeById(id, settings.installedThemes))}
          onRemove={(id) =>
            update({
              installedThemes: removeTheme(settings.installedThemes ?? [], id),
              appearance: appearanceWithout(settings.appearance, id, DEFAULT_APPEARANCE),
            })
          }
        />
      ) : view === 'trainer' ? (
        <TrainerView />
      ) : view === 'insights' ? (
        <InsightsView
          event={event}
          profileName={settings.profile.name}
          onProfileName={(name) => update({ profile: { ...settings.profile, name } })}
          avatar={settings.profile.avatar}
          onAvatar={(avatar) => update({ profile: { name: settings.profile.name, ...(avatar && { avatar }) } })}
          onOpenTrainer={() => setView('trainer')}
          onOpenTimer={() => setView('timer')}
        />
      ) : (
        <TimerScreen
          layout={settings.layout}
          onLayout={(layout) => update({ layout })}
          editing={layoutEditing}
          onDone={() => setEditingLayout(false)}
          onRemove={removePanelUndoable}
          onRestore={(id) => setPanelShown(id, true)}
          onReset={resetLayout}
          onConfigure={configure}
          onEdit={() => setEditingLayout(true)}
          panelMenus={{
            scramble: [
              {
                label: 'Copy scramble',
                disabled: !queue.scramble,
                onSelect: () =>
                  void navigator.clipboard
                    .writeText(queue.scramble ?? '')
                    .then(() => show({ message: 'Scramble copied' }), () => show({ message: 'Could not copy the scramble' })),
              },
              { label: 'Previous scramble', disabled: !queue.canGoBack, onSelect: queue.previous },
              { label: 'Next scramble', onSelect: queue.next },
            ],
          }}
          nodes={{
            scramble: !hiddenPanels.includes('scramble') && (
              <ScrambleBar
                puzzle={eventDef(event).puzzle}
                scramble={queue.scramble}
                canGoBack={queue.canGoBack}
                onPrevious={queue.previous}
                onNext={queue.next}
                onCustom={queue.setCustom}
                event={event}
                scrambleType={scrambleType}
                onScrambleType={setScrambleType}
                long={isLongScramble(event)}
              />
            ),
            timer: (
              <main className="surface" {...(settings.inputMode === 'timer' ? timer.surface : {})}>
                {cubeMode ? (
                  <CubeTimer
                    mode={cubeMode}
                    scramble={queue.scramble}
                    inspection={config.inspection}
                    decimals={decimals}
                    disabled={modalOpen}
                    onFinish={onCubeFinish}
                    onCallout={onCallout}
                    onFocusChange={setCubeSolving}
                  />
                ) : usesCube ? (
                  <p className="timer-hint cube-unsupported">
                    The {settings.inputMode === 'virtual' ? 'virtual' : 'smart'} cube is a 3x3. Switch to a 3x3 event,
                    or change the input in Settings.
                  </p>
                ) : settings.inputMode === 'typing' ? (
                  <TypedEntry
                    onSubmit={(timeMs, penalty) =>
                      addSolve({
                        timeMs,
                        penalty,
                        scramble: queue.scramble ?? '',
                      })
                    }
                  />
                ) : (
                  <TimerDisplay
                    state={timer.state}
                    now={timer.now}
                    config={config}
                    last={last}
                    decimals={decimals}
                    options={timerOptions}
                    averages={timerAverages}
                    diffMs={timerDiff}
                  />
                )}
                {burst > 0 && <div key={burst} className="burst" aria-hidden="true" />}
              </main>
            ),
            camera: (
              <CameraPanel
                camera={camera}
                videoRef={cameraVideo}
                phone={{ pairing: { state: 'idle' }, start: () => {}, stop: () => {} }}
                canSwitchSource={false}
                followCube={cameraPanelOptions.followCube}
                followStatus={cameraFollowEnabled ? scrambleCheck : null}
                box={scrambleCheck.box}
                active={cameraActive}
                recording={recorder.recording}
                deviceId={settings.cameraId}
                blockedReason={cameraBlocked}
                onActive={setCameraActive}
                onDevice={(cameraId) => update({ cameraId })}
                calibration={event === '333' && timer.state.phase === 'idle' && queue.scramble ? {
                  ready: Boolean(activePovCalibration),
                  open: () => setPovScramble(queue.scramble ?? null),
                } : undefined}
                check={checkApplies && settings.scrambleCheck ? scrambleCheck : null}
                reconstruct={reconstructOn ? videoRecon.status : null}
              />
            ),
            preview: features.preview && (
              <ScramblePreview event={event} scramble={queue.scramble} mode={previewOptions.mode} appearance={settings.cube}
                follow={{ pose: scrambleCheck.pose, transform: activePovCalibration?.transform ?? null, enabled: previewFollowEnabled }} />
            ),
            trend: features.chart && <TrendChart options={trendOptions} results={solves} ao5={ao5} ao12={ao12} ao100={ao100} onOpen={setOpenSolve} />,
            histogram: features.histogram && <Histogram options={histogramOptions} results={solves} />,
            clock: features.clock && <ClockPanel options={clockOptions} />,
            stats: !hiddenPanels.includes('stats') && (
              <StatsPanel
                options={statsOptions}
                summary={summary}
                latest={last ? effectiveMs(last) : NaN}
                outlook={outlook}
                decimals={decimals}
                onOpenSolve={setOpenSolve}
              />
            ),
            times: !hiddenPanels.includes('times') && (
              <TimesList
                options={timesOptions}
                event={event}
                solves={solves}
                rolling={listRolling}
                summary={listSummary}
                decimals={decimals}
                onOpen={setOpenSolve}
                onPenalty={setPenalty}
                cubes={eventCubes}
                onCube={setSolveCube}
                onCopyScramble={copyScramble}
                onRedo={redoSolve}
                onDelete={deleteSolve}
                reconstructProgress={(id) => reconstructProgress(videoRecon, id)}
              />
            ),
          }}
        />
      )}

      <SolveDialog
        solve={opened}
        number={openSolve + 1}
        event={event}
        previewMode={settings.preview}
        wideMoves={settings.wideMoves}
        cube={settings.cube}
        decimals={decimals}
        onClose={() => setOpenId(null)}
        onPenalty={(p) => opened && setPenalty(opened, p)}
        cubes={cubes}
        onCube={(cube) => opened && setSolveCube(opened, cube)}
        onComment={(comment) => opened && void db.solves.update(opened.id, { comment: comment || undefined })}
        onDelete={() => {
          if (opened) deleteSolve(opened);
          setOpenId(null);
        }}
        onReconstruct={opened && event === '333' && opened.scramble ? () => videoRecon.enqueue(opened.id, opened.scramble) : null}
        reconstructNote={opened && videoRecon.status.stage !== 'idle' && videoRecon.status.solveId === opened.id ? reconstructNote(videoRecon.status) : null}
        reconstructBusy={videoRecon.status.stage === 'reading' || videoRecon.status.stage === 'downloading' || videoRecon.status.stage === 'loading-models' || videoRecon.status.stage === 'decoding'}
        reconstructProgress={opened ? reconstructProgress(videoRecon, opened.id) : null}
        onPrevious={openSolve > 0 ? () => setOpenSolve(openSolve - 1) : null}
        onNext={openSolve >= 0 && openSolve < solves.length - 1 ? () => setOpenSolve(openSolve + 1) : null}
        stepAverages={sessionSteps}
        cloudVision={activeCloudConfig(settings.cloudVision)}
      />
      <DownloadsDialog open={downloadsOpen} onClose={() => setDownloadsOpen(false)} />
      <AskProvider value={ask}>
      <SettingsDialog
        event={event}
        open={settingsTab !== null}
        tab={settingsTab ?? 'timer'}
        onTab={setSettingsTab}
        onClose={() => setSettingsTab(null)}
        settings={settings}
        onUndoable={(message, undo) => show({ message, action: { label: 'Undo', run: undo } })}
        onChange={(patch) => {
          // A fresh choice in Settings wins over this panel's own stored view.
          if (patch.preview) updatePanelOptions((cur) => resetOptions(cur, 'preview'));
          update(patch);
        }}
        onPickTheme={(id) => {
          const theme = themeById(id, settings.installedThemes);
          if (isGlobal(theme)) setSettingsTab(null);
          pickTheme(theme);
        }}
        data={dataActions}
      />
      </AskProvider>
      <ApplyThemeDialog
        theme={applying}
        onClose={() => setApplying(null)}
        onApply={(chosen) => {
          if (applying) applyTheme(applying, chosen);
          setApplying(null);
        }}
      />
      <SaveThemeDialog
        open={savingTheme}
        onClose={() => setSavingTheme(false)}
        onSave={(name, chosen, andDownload) => {
          const pkg = captureTheme(settings, name, chosen, settings.installedThemes);
          update({ installedThemes: installTheme(settings.installedThemes ?? [], pkg) });
          if (andDownload) download(`${pkg.id}.json`, JSON.stringify(pkg, null, 2), 'application/json');
          setSavingTheme(false);
          show({ message: `Saved "${pkg.name}" to your themes${andDownload ? ' and downloaded it' : ''}` });
        }}
      />
      <Modal open={calibratingPov} title="Calibrate Cuber POV" className="pov-calibration-dialog" onClose={() => setPovScramble(null)}>
        {povScramble !== null && <PovCalibration liveStream={camera.stream} cameraId={effectiveDeviceId} cameraError={camera.error} scramble={povScramble} settings={settings} onCancel={() => setPovScramble(null)}
          onSave={(povCalibration) => { update({ povCalibrations: withCameraCalibration(settings.povCalibrations, povCalibration) }); setPovScramble(null); }} />}
      </Modal>
      {askNode}
      <PanelOptionsDialog
        panel={configuring}
        options={configuring ? optionsFor(configuring, withLegacyFallbacks(settings.panelOptions, settings)) : {}}
        onChange={(fn) =>
          configuring &&
          updatePanelOptions((cur) => {
            const next = withOptions(cur, configuring, fn(optionsFor(configuring, withLegacyFallbacks(cur, settings)) as unknown as Record<string, unknown>) as unknown as PanelOptionsMap[typeof configuring]);
            // Keep the older global preview setting (used by the solve dialog) in step.
            if (configuring === 'preview') update({ preview: optionsFor('preview', next).mode });
            return next;
          })
        }
        onReset={() => configuring && updatePanelOptions((cur) => resetOptions(cur, configuring))}
        onClose={() => setConfiguring(null)}
      />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} />
      <Toasts toasts={toasts} dismiss={dismiss} />
    </div>
  );
}
