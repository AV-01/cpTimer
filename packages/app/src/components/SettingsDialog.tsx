import { useAsk } from './AskDialog.js';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, videoUsage } from '../data/db.js';
import { DEFAULT_APPEARANCE_CUBE } from '../cube/appearance.js';
import { DEFAULT_SETTINGS, type OrientationColour, type Settings } from '../data/settings.js';
import { APP_VERSION } from '../version.js';
import { FEATURES, type FeatureId } from '../features.js';
import { PANEL_NAMES } from '../layout/model.js';
import { CONFIGURABLE, optionsFor, resetOptions, withLegacyFallbacks, withOptions, type ConfigurablePanel, type PanelOptionsMap } from '../layout/panel-options.js';
import { PanelOptionsForm } from './PanelOptionsDialog.js';
import { FONTS, SURFACE_STYLES, allThemes, themeById, type Appearance } from '../theme/themes.js';
import { componentsOf, contentsLabel, isGlobal } from '../theme/globalTheme.js';
import { DEFAULT_SOUNDS, SOUND_EVENTS, SOUND_EVENT_LABELS, SOUND_THEMES, normaliseSounds, playSound, type SoundSettings } from '../sound/sounds.js';
import { Icon, Modal } from './Modal.js';
import { Select } from './Select.js';
import { CubeAppearanceEditor } from './CubeAppearanceEditor.js';
import { WallpaperEditor } from './WallpaperEditor.js';
import { normaliseWallpaper } from '../wallpaper/model.js';
import { diagnoseWebGpu } from '../camera/webgpu-diagnostics.js';
import { checkCloudHealth } from '../camera/cloud-client.js';
import { downloadVisionJournal } from '../camera/reconstruction-journal.js';
import { CubesPanel } from './CubesPanel.js';
import { LubesPanel } from './LubesPanel.js';
import './SettingsDialog.css';
import type { EventId } from '@cube/timer';

export type SettingsTab = 'timer' | 'appearance' | 'sounds' | 'cube' | 'panels' | 'vision' | 'plugins' | 'data' | 'cubes' | 'lubes' | 'about';

interface Props {
  open: boolean;
  tab: SettingsTab;
  onTab: (tab: SettingsTab) => void;
  onClose: () => void;
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  /** Event of the current session, for the Cubes tab. */
  event?: EventId;

  /** Picks a theme: straight away, or through the apply dialog when it brings more than colours and fonts. */
  onPickTheme: (themeId: string) => void;
  /** Reports a change that can be undone (Defaults, wallpaper removal), shown as an Undo toast. */
  onUndoable: (message: string, undo: () => void) => void;
  data: {
    saveTheme: () => void;
    exportBackup: () => void;
    importBackup: () => void;
    importCsTimer: () => void;
    exportCsv: () => void;
    exportTheme: () => void;
    importTheme: () => void;
  };
}

const TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: 'timer', label: 'Timer' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'sounds', label: 'Sounds' },
  { id: 'cube', label: 'Virtual cube' },
  { id: 'panels', label: 'Panels' },
  { id: 'vision', label: 'Vision' },
  { id: 'cubes', label: 'Cubes' },
  { id: 'lubes', label: 'Lubes' },
  { id: 'plugins', label: 'Plugins' },
  { id: 'data', label: 'Data' },
  { id: 'about', label: 'About' },
];

/** What each page's Defaults button puts back (pages that are lists, not settings, have none). */
const TAB_DEFAULTS: Partial<Record<SettingsTab, ReadonlyArray<keyof Settings>>> = {
  timer: ['inspection', 'holdMs', 'minSolveMs', 'decimals', 'inputMode', 'runningDisplay'],
  appearance: ['appearance', 'wallpaper', 'dayNight'],
  sounds: ['sounds'],
  cube: ['cube', 'preview'],
  panels: ['panelOptions'],
  vision: ['scrambleCheck', 'videoReconstruct', 'solvingOrientation', 'wideMoves', 'cloudVision'],
  plugins: ['features'],
};

/** Pages whose rows the search goes through. */
const SEARCHABLE: readonly SettingsTab[] = ['timer', 'appearance', 'sounds', 'vision', 'plugins', 'data', 'about'];

/** The search text, lowercased; '' when not searching. */
const SearchQuery = createContext('');
const useMatches = (...texts: Array<string | undefined>): boolean => {
  const q = useContext(SearchQuery);
  return !q || texts.some((t) => t?.toLowerCase().includes(q));
};

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const COLOUR_OPTIONS: [OrientationColour, string][] = [
  ['white', 'White'], ['yellow', 'Yellow'], ['green', 'Green'], ['blue', 'Blue'], ['red', 'Red'], ['orange', 'Orange'],
];

export function SettingsDialog({ open, tab, onTab, onClose, settings, onChange, event = '333', onPickTheme, onUndoable, data }: Props) {
  const appearance = settings.appearance;
  const installed = settings.installedThemes ?? [];
  const [panelTab, setPanelTab] = useState<ConfigurablePanel>('timer');
  // Clicking Cubes while already on it (e.g. inside the cube editor) returns to the list.
  const [cubesKey, setCubesKey] = useState(0);
  // Visible confirmation that an export ran (the browser's own download UI can be easy to miss).
  const [exported, setExported] = useState<string | null>(null);
  const [gpuReport, setGpuReport] = useState<string | null>(null);
  const [gpuChecking, setGpuChecking] = useState(false);
  const [cloudChecking, setCloudChecking] = useState(false);
  const [cloudReport, setCloudReport] = useState<string | null>(null);
  useEffect(() => {
    if (!exported) return;
    const t = setTimeout(() => setExported(null), 2500);
    return () => clearTimeout(t);
  }, [exported]);
  const exportAs = (key: string, run: () => void | Promise<void>) => async () => {
    await run();
    setExported(key);
  };
  const Done = ({ k }: { k: string }) =>
    exported === k ? (
      <span className="muted" role="status">
        Exported
      </span>
    ) : null;
  const setAppearance = (patch: Partial<Appearance>) => onChange({ appearance: { ...appearance, ...patch } });
  const panelForm = (id: ConfigurablePanel) => {
    const current = () => optionsFor(id, withLegacyFallbacks(settings.panelOptions, settings));
    return (
      <PanelOptionsForm
        panel={id}
        options={current()}
        onChange={(fn) =>
          onChange({
            panelOptions: withOptions(settings.panelOptions, id, fn(current() as unknown as Record<string, unknown>) as unknown as PanelOptionsMap[typeof id]),
          })
        }
      />
    );
  };
  const sounds = normaliseSounds(settings.sounds);
  const setSounds = (patch: Partial<SoundSettings>) => onChange({ sounds: { ...sounds, ...patch } });
  const dayNight = settings.dayNight ?? { enabled: false, light: 'paper', dark: 'midnight' };
  const themeOptions = allThemes(installed).map((t) => [t.id, t.name] as const);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const showTab = (t: SettingsTab) => (q ? SEARCHABLE.includes(t) : tab === t);
  const tabTitle = (t: SettingsTab) => q && <h3 className="search-tab-title">{TABS.find((x) => x.id === t)?.label}</h3>;
  const panelRef = useRef<HTMLDivElement>(null);
  const [noResults, setNoResults] = useState(false);
  // While searching: hide page titles with no matching rows, and say so when nothing matches.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || !q) return setNoResults(false);
    let total = 0;
    for (const title of panel.querySelectorAll<HTMLElement>('.search-tab-title')) {
      let n = 0;
      for (let el = title.nextElementSibling; el && !el.classList.contains('search-tab-title'); el = el.nextElementSibling)
        n += el.matches('.setting-row') ? 1 : el.querySelectorAll('.plugin').length;
      title.hidden = n === 0;
      total += n;
    }
    setNoResults(total === 0);
  });
  const defaultsKeys = TAB_DEFAULTS[tab];
  const atDefaults = !defaultsKeys || defaultsKeys.every((k) => same(settings[k], DEFAULT_SETTINGS[k]));
  const toDefaults = () => {
    if (!defaultsKeys) return;
    const before = Object.fromEntries(defaultsKeys.map((k) => [k, settings[k]])) as Partial<Settings>;
    onChange(Object.fromEntries(defaultsKeys.map((k) => [k, DEFAULT_SETTINGS[k]])) as Partial<Settings>);
    onUndoable(`${TABS.find((x) => x.id === tab)?.label} settings back to defaults`, () => onChange(before));
  };
  const setFeature = (id: FeatureId, on: boolean) => onChange({ features: { ...settings.features, [id]: on } });

  return (
    <Modal open={open} onClose={onClose} title="Settings" className="settings-dialog">
      <div className="settings-layout">
        <nav className="tabs" role="tablist" aria-label="Settings sections">
          <input
            type="search"
            className="settings-search"
            placeholder="Search settings"
            aria-label="Search settings"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={!q && tab === t.id} onClick={() => { setQuery(''); if (t.id === tab && t.id === 'cubes') setCubesKey((k) => k + 1); else onTab(t.id); }}>
              {t.label}
            </button>
          ))}
        </nav>

        <SearchQuery.Provider value={q}>
        <div ref={panelRef} className={`tab-panel${q ? ' searching' : ''}`} role="tabpanel">
          {q && noResults && <p className="muted search-empty">No settings match "{query.trim()}".</p>}
          {showTab('timer') && (
            <>
              {tabTitle('timer')}
              <Row
                label="WCA inspection"
                hint="15 s, +2 after 15 s, DNF after 17 s. Always off for blindfolded events."
              >
                <Toggle checked={settings.inspection} onChange={(v) => onChange({ inspection: v })} />
              </Row>
              <Row
                stack
                label="Input"
                hint="Typing is for Stackmat or phone timers. Virtual and smart cubes record every move, so the solve can be replayed and analysed (3x3 events)."
              >
                <Choice
                  label="Input"
                  value={settings.inputMode}
                  options={[
                    ['timer', 'Timer'],
                    ['typing', 'Typing'],
                  ]}
                  onChange={(v) => onChange({ inputMode: v })}
                />
              </Row>
              <Row label="Hold to start" hint="How long to hold before the timer is ready.">
                <Choice
                  label="Hold to start"
                  value={String(settings.holdMs)}
                  options={[
                    ['0', 'Off'],
                    ['300', '0.3 s'],
                    ['550', '0.55 s'],
                    ['1000', '1 s'],
                  ]}
                  onChange={(v) => onChange({ holdMs: Number(v) })}
                />
              </Row>
              <Row label="Misfire guard" hint="Ignore stops this soon after starting.">
                <Choice
                  label="Misfire guard"
                  value={String(settings.minSolveMs)}
                  options={[
                    ['0', 'Off'],
                    ['300', '0.3 s'],
                    ['1000', '1 s'],
                    ['2000', '2 s'],
                  ]}
                  onChange={(v) => onChange({ minSolveMs: Number(v) })}
                />
              </Row>
              <Row label="Timer display" hint="What the clock shows while running, its font and size, and the labels under it.">
                <button type="button" onClick={() => { setPanelTab('timer'); onTab('panels'); }}>
                  Timer panel options…
                </button>
              </Row>
              <Row label="Precision">
                <Choice
                  label="Precision"
                  value={String(settings.decimals)}
                  options={[
                    ['2', '0.01 s'],
                    ['3', '0.001 s'],
                  ]}
                  onChange={(v) => onChange({ decimals: Number(v) as 2 | 3 })}
                />
              </Row>
            </>
          )}

          {showTab('appearance') && (
            <>
              {tabTitle('appearance')}
              <h3 className="settings-section">Global theme</h3>
              <div className="theme-grid" role="radiogroup" aria-label="Theme">
                {allThemes(installed).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={appearance.themeId === t.id}
                    className={`theme-swatch swatch-${t.style ?? 'soft'}`}
                    style={{
                      background: `linear-gradient(135deg, ${t.colors.bg}, ${t.colors.bg2})`,
                      color: t.colors.text,
                    }}
                    title={contentsLabel(componentsOf(t))}
                    onClick={() => onPickTheme(t.id)}
                  >
                    <span className="swatch-dot" style={{ background: t.colors.accent }} />
                    <span className="swatch-name">{t.name}</span>
                    {isGlobal(t) && <span className="swatch-global">Global</span>}
                  </button>
                ))}
              </div>
              <div className="button-row theme-store-link">
                <button type="button" onClick={data.saveTheme}>
                  Save current theme…
                </button>
              </div>
              <Row label="Day and night themes" hint="Follow the system's light or dark setting, with one theme for each.">
                <Toggle checked={dayNight.enabled} onChange={(v) => onChange({ dayNight: { ...dayNight, enabled: v } })} />
              </Row>
              {dayNight.enabled && (
                <>
                  <Row label="Light theme">
                    <Choice label="Light theme" value={dayNight.light} options={themeOptions} onChange={(v) => onChange({ dayNight: { ...dayNight, light: v } })} />
                  </Row>
                  <Row label="Dark theme">
                    <Choice label="Dark theme" value={dayNight.dark} options={themeOptions} onChange={(v) => onChange({ dayNight: { ...dayNight, dark: v } })} />
                  </Row>
                </>
              )}
              <h3 className="settings-section">Colours</h3>
              <Row
                stack
                label="Surface"
                hint="How panels and buttons are drawn. Match theme uses the style that comes with the selected theme card; the others override it, whatever the colours."
              >
                <Choice
                  label="Surface"
                  value={appearance.style ?? 'theme'}
                  options={[['theme', 'Match theme'], ...SURFACE_STYLES.map((st) => [st.id, st.name] as const)]}
                  onChange={(v) => setAppearance({ style: v === 'theme' ? null : v })}
                />
              </Row>
              <Row label="Accent colour" hint="Overrides the theme's highlight colour. Click the swatch to pick one.">
                <div className="accent-row">
                  <label className="accent-picker">
                    <input
                      type="color"
                      aria-label="Accent colour"
                      value={appearance.accent ?? themeById(appearance.themeId, installed).colors.accent}
                      onChange={(e) => setAppearance({ accent: e.target.value })}
                    />
                    <code className="accent-hex">{(appearance.accent ?? themeById(appearance.themeId, installed).colors.accent).toUpperCase()}</code>
                    <span className="accent-edit">{appearance.accent ? 'Custom' : 'Theme colour'}</span>
                  </label>
                  {appearance.accent && (
                    <button type="button" className="ghost" onClick={() => setAppearance({ accent: null })}>
                      Reset
                    </button>
                  )}
                </div>
              </Row>
              <Row label="Background gradient">
                <Toggle checked={appearance.gradient} onChange={(v) => setAppearance({ gradient: v })} />
              </Row>
              <Row label="Panel shadows" hint="Shadows around panels and dialogs. csTimer calls this the UI design: shadow or no shadow.">
                <Toggle checked={appearance.panelShadow !== false} onChange={(v) => setAppearance({ panelShadow: v })} />
              </Row>
              <h3 className="settings-section">Fonts and sizes</h3>
              <FontRow
                hint="The timer panel can use its own font instead (Configure Timer…)."
                label="Timer font"
                value={appearance.timerFont}
                onChange={(v) => setAppearance({ timerFont: v })}
              />
              <FontRow
                label="Scramble font"
                value={appearance.scrambleFont}
                onChange={(v) => setAppearance({ scrambleFont: v })}
              />
              <FontRow
                label="Interface font"
                value={appearance.uiFont}
                onChange={(v) => setAppearance({ uiFont: v })}
              />
              <Row label="Timer size" hint="Set on the timer panel itself, with its font override and what it shows.">
                <button type="button" onClick={() => { setPanelTab('timer'); onTab('panels'); }}>
                  Timer panel options…
                </button>
              </Row>
              <Row label="Scramble size">
                <Slider
                  label="Scramble size"
                  min={0.7}
                  max={1.6}
                  step={0.05}
                  value={appearance.scrambleScale}
                  onChange={(v) => setAppearance({ scrambleScale: v })}
                />
              </Row>
              <Row label="Reduce motion">
                <Toggle checked={appearance.reducedMotion} onChange={(v) => setAppearance({ reducedMotion: v })} />
              </Row>
              <WallpaperEditor value={normaliseWallpaper(settings.wallpaper)} onChange={(wallpaper) => onChange({ wallpaper })} onUndoable={onUndoable} />
              <Row label="Share your theme" hint="Themes are plain JSON files, safe to share and install.">
                <div className="button-row">
                  <button type="button" onClick={exportAs('theme', data.exportTheme)}>
                    <Icon name="download" /> Export
                  </button>
                  <Done k="theme" />
                  <button type="button" onClick={data.importTheme}>
                    <Icon name="upload" /> Import
                  </button>
                </div>
              </Row>
            </>
          )}

          {showTab('sounds') && (
            <>
              {tabTitle('sounds')}
              <Row label="Sounds" hint="Beeps for inspection, the start and stop of the timer and new personal bests.">
                <Toggle checked={sounds.enabled} onChange={(v) => setSounds({ enabled: v })} />
              </Row>
              <Row stack label="Sound theme" hint={SOUND_THEMES.find((t) => t.id === sounds.theme)?.description}>
                <Choice label="Sound theme" value={sounds.theme} options={SOUND_THEMES.map((t) => [t.id, t.name] as const)} onChange={(v) => setSounds({ theme: v })} />
              </Row>
              <Row label="Volume">
                <Slider label="Volume" min={0} max={1} step={0.05} value={sounds.volume} onChange={(v) => setSounds({ volume: v })} />
              </Row>
              <h3 className="settings-section">Events</h3>
              {SOUND_EVENTS.map((e) => (
                <Row key={e} label={SOUND_EVENT_LABELS[e]}>
                  <div className="button-row">
                    <button type="button" className="ghost" onClick={() => playSound(sounds, e, true)} aria-label={`Play ${SOUND_EVENT_LABELS[e]}`}>
                      Play
                    </button>
                    <Toggle
                      label={SOUND_EVENT_LABELS[e]}
                      checked={!sounds.muted.includes(e)}
                      onChange={(on) => setSounds({ muted: on ? sounds.muted.filter((m) => m !== e) : [...sounds.muted, e] })}
                    />
                  </div>
                </Row>
              ))}
              <Row label="Defaults" hint="Sounds off, the Beeps theme, every event on.">
                <button type="button" onClick={() => onChange({ sounds: DEFAULT_SOUNDS })}>
                  Reset sounds
                </button>
              </Row>
            </>
          )}

          {showTab('cube') && (
            <>
              <CubeAppearanceEditor value={settings.cube ?? DEFAULT_APPEARANCE_CUBE} onChange={(cube) => onChange({ cube })} />
              <section className="settings-section" aria-label="Scramble preview">
                <h3 className="cube-editor-title">Scramble preview</h3>
                <p className="muted">The scramble preview panel draws this cube. Also under right-click › Configure on the panel.</p>
                {panelForm('preview')}
              </section>
            </>
          )}

          {showTab('panels') && (
            <div className="panels-tab">
              <p className="muted panels-intro">
                The same options as right-clicking a panel and choosing Configure. Changes apply as you make them.
              </p>
              <div className="panels-layout">
                <div className="segmented panels-list" role="radiogroup" aria-label="Panel">
                  {CONFIGURABLE.map((id) => (
                    <button key={id} type="button" role="radio" aria-checked={panelTab === id} aria-pressed={panelTab === id} onClick={() => setPanelTab(id)}>
                      {PANEL_NAMES[id]}
                    </button>
                  ))}
                </div>
                <div className="panels-form">
                  {panelForm(panelTab)}
                  <button type="button" className="ghost" onClick={() => onChange({ panelOptions: resetOptions(settings.panelOptions, panelTab) })}>
                    Reset {PANEL_NAMES[panelTab]} to defaults
                  </button>
                </div>
              </div>
            </div>
          )}
          {showTab('lubes') && <LubesPanel />}
          {showTab('cubes') && <CubesPanel key={cubesKey} settings={settings} onChange={onChange} event={event} />}

          {showTab('vision') && (
            <>
              {tabTitle('vision')}
              <p className="muted tab-intro">
                Video reconstruction, live scramble checking and POV calibration run in this browser. WebGPU is used when available; video reconstruction falls back to CPU WASM when it is not (slower). Pinned model checkpoints download directly from their source when needed, are cached on this device after verification, and camera frames and solve footage stay here.
              </p>
               <Row label="WebGPU diagnostics" hint="Check whether this page and its workers can obtain a WebGPU adapter.">
                 <button
                   type="button"
                   disabled={gpuChecking}
                   onClick={async () => {
                     setGpuChecking(true);
                     setGpuReport(null);
                     try { setGpuReport(await diagnoseWebGpu()); }
                     catch (error) { setGpuReport(`WebGPU diagnostic failed: ${error instanceof Error ? error.message : String(error)}`); }
                     finally { setGpuChecking(false); }
                   }}
                 >
                   {gpuChecking ? 'Testing…' : 'Test WebGPU'}
                 </button>
               </Row>
               {gpuReport && <pre className="webgpu-diagnostics" role="status">{gpuReport}</pre>}
               {gpuReport && <Row label="Reconstruction diagnostics" hint="Save the last reconstruction journal, observation summary and decoder attempts as JSON.">
                 <button type="button" onClick={() => downloadVisionJournal()}>Download diagnostics</button>
               </Row>}
               <Row label="Camera panel" hint="These are also available by right-clicking the Camera panel and choosing Configure.">
                 {panelForm('camera')}
               </Row>
              <Row label="Top colour" hint="Fallback before a starting Cuber POV is set. Video may infer a different top from the cross.">
                <Choice
                  label="Top colour"
                  value={settings.solvingOrientation?.top ?? 'yellow'}
                  options={COLOUR_OPTIONS}
                  onChange={(v) => onChange({ solvingOrientation: { top: v, front: settings.solvingOrientation?.front ?? 'blue' } })}
                />
              </Row>
              <Row label="Colour toward you" hint="Fallback for reconstructions without a starting Cuber POV. Choose the centre toward you, not toward the camera.">
                <Choice
                  label="Colour toward you"
                  value={settings.solvingOrientation?.front ?? 'blue'}
                  options={COLOUR_OPTIONS}
                  onChange={(v) => onChange({ solvingOrientation: { top: settings.solvingOrientation?.top ?? 'yellow', front: v } })}
                />
              </Row>
              <Row label="Wide moves" hint="How wide turns are written in reconstructions.">
                <Choice
                  label="Wide moves"
                  value={settings.wideMoves ?? 'lower'}
                  options={[
                    ['lower', 'r'],
                    ['w', 'Rw'],
                  ]}
                  onChange={(v) => onChange({ wideMoves: v })}
                />
              </Row>
              <Row
                label="Cloud GPU (Modal)"
                hint="Explicit opt-in: sends solve clips to your Modal endpoint for NVIDIA T4 vision + CFOP analysis instead of slow browser WebGPU. Clips are deleted immediately after processing. Off by default (local only)."
              >
                <Toggle
                  label="Use cloud GPU (Modal)"
                  checked={settings.cloudVision?.enabled === true}
                  onChange={(enabled) =>
                    onChange({
                      cloudVision: {
                        endpoint: settings.cloudVision?.endpoint ?? '',
                        ...(settings.cloudVision?.token ? { token: settings.cloudVision.token } : {}),
                        enabled,
                      },
                    })
                  }
                />
              </Row>
              <Row label="Modal endpoint URL" hint="Paste the URL printed by `modal deploy cloud/modal_app.py`.">
                <input
                  type="url"
                  className="text-input"
                  placeholder="https://your-user--cptimer-vision-api-api.modal.run"
                  aria-label="Modal endpoint URL"
                  value={settings.cloudVision?.endpoint ?? ''}
                  onChange={(e) =>
                    onChange({
                      cloudVision: {
                        enabled: settings.cloudVision?.enabled === true,
                        endpoint: e.target.value,
                        ...(settings.cloudVision?.token ? { token: settings.cloudVision.token } : {}),
                      },
                    })
                  }
                />
              </Row>
              <Row label="API token (optional)" hint="Required only if you configured CPTIMER_API_TOKEN as a Modal secret.">
                <input
                  type="password"
                  className="text-input"
                  placeholder="Bearer token"
                  aria-label="Cloud API token"
                  value={settings.cloudVision?.token ?? ''}
                  onChange={(e) =>
                    onChange({
                      cloudVision: {
                        enabled: settings.cloudVision?.enabled === true,
                        endpoint: settings.cloudVision?.endpoint ?? '',
                        ...(e.target.value ? { token: e.target.value } : {}),
                      },
                    })
                  }
                />
              </Row>
              <Row label="Test cloud endpoint" hint="Checks GET /health on your configured Modal endpoint.">
                <button
                  type="button"
                  disabled={cloudChecking || !(settings.cloudVision?.endpoint?.trim())}
                  onClick={async () => {
                    setCloudChecking(true);
                    setCloudReport(null);
                    const result = await checkCloudHealth(settings.cloudVision?.endpoint ?? '', settings.cloudVision?.token);
                    setCloudReport(
                      result.ok
                        ? `Connected · GPU: ${result.gpu ?? 'unknown'}${result.authRequired ? ' · Auth enabled' : ''}`
                        : `Connection failed: ${result.error ?? 'Unknown error'}`,
                    );
                    setCloudChecking(false);
                  }}
                >
                  {cloudChecking ? 'Testing…' : 'Test connection'}
                </button>
              </Row>
              {cloudReport && <pre className="webgpu-diagnostics" role="status">{cloudReport}</pre>}
            </>
          )}

          {showTab('plugins') && (
            <>
              {tabTitle('plugins')}
              <p className="muted tab-intro">
                Built-in plugins. Turn off anything you don't use to keep the timer screen calm.
              </p>
              <ul className="plugin-list">
                {FEATURES.filter((f) => !q || `${f.name} ${f.description}`.toLowerCase().includes(q)).map((f) => (
                  <li key={f.id} className="plugin">
                    <div>
                      <strong>
                        {f.name}
                      </strong>
                      <p className="muted">{f.description}</p>
                    </div>
                    <Toggle checked={settings.features[f.id]} onChange={(v) => setFeature(f.id, v)} label={f.name} />
                  </li>
                ))}
              </ul>
            </>
          )}

          {showTab('data') && (
            <>
              {tabTitle('data')}
              <p className="muted tab-intro">Everything is stored in this browser. Back up regularly.</p>
              <Row label="Full backup" hint="Every session, solve and setting as one JSON file.">
                <div className="button-row">
                  <button type="button" onClick={exportAs('backup', data.exportBackup)}>
                    <Icon name="download" /> Export
                  </button>
                  <Done k="backup" />
                  <button type="button" onClick={data.importBackup}>
                    <Icon name="upload" /> Restore backup
                  </button>
                </div>
              </Row>
              <Row label="Current session" hint="Spreadsheet-friendly CSV.">
                <div className="button-row">
                  <button type="button" onClick={exportAs('csv', data.exportCsv)}>
                    <Icon name="download" /> Export CSV
                  </button>
                  <Done k="csv" />
                </div>
              </Row>
              <Row label="csTimer" hint="Import a csTimer export (Export → to file).">
                <button type="button" onClick={data.importCsTimer}>
                  <Icon name="upload" /> Import csTimer
                </button>
              </Row>
              <section className="danger-zone" aria-label="Delete data">
                <h3>Danger zone</h3>
                <VideoStorageRow />
              </section>
            </>
          )}
          {showTab('about') && (!q || 'about cptimer source code github report issues open source third-party notices licenses licence attribution'.includes(q)) && (
            <>
              {tabTitle('about')}
              <p className="muted tab-intro">cpTimer v{APP_VERSION} is an open-source speedcubing timer.</p>
              <Row label="Source code" hint="Browse the source and report issues on GitHub.">
                <a href="https://github.com/sixtyfour1016/cpTimer" target="_blank" rel="noopener noreferrer">View source on GitHub</a>
              </Row>
              <Row label="Third-party licenses" hint="License texts and attribution for bundled components.">
                <a href="/third-party-notices.html" target="_blank" rel="noopener noreferrer">Third-party notices</a>
              </Row>
            </>
          )}
          {!q && defaultsKeys && (
            <footer className="settings-footer">
              <button type="button" onClick={toDefaults} disabled={atDefaults} title="Put this page's settings back to their defaults (you can undo)">
                Defaults
              </button>
            </footer>
          )}
        </div>
        </SearchQuery.Provider>
      </div>
    </Modal>
  );
}

function Row({ label, hint, stack, children }: { label: string; hint?: string; stack?: boolean; children: ReactNode }) {
  if (!useMatches(label, hint)) return null;
  return (
    <div className={`setting-row${stack ? ' stacked' : ''}`}>
      <div className="setting-text">
        <div className="setting-label">{label}</div>
        {hint && <div className="setting-hint">{hint}</div>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="switch"
      onClick={() => onChange(!checked)}
    >
      <span className="switch-thumb" />
    </button>
  );
}

/** One choice from a list, as a dropdown (csTimer's settings are all dropdowns). */
function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (v: T) => void;
}) {
  return (
    <Select
      className="setting-select"
      label={label}
      value={value}
      options={options.map(([v, text]) => ({ value: v, label: text }))}
      onChange={(v) => onChange(v as T)}
    />
  );
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div className="slider">
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ '--pct': `${pct}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <output aria-live="off">{Math.round(value * 100)}%</output>
    </div>
  );
}

function FontRow({ label, hint, value, onChange }: { label: string; hint?: string; value: string; onChange: (v: string) => void }) {
  const [id] = useState(() => `font-${label.replace(/\s/g, '-').toLowerCase()}`);
  return (
    <Row label={label} hint={hint}>
      <Select
        className="select-fill"
        label={label}
        value={value}
        // App-wide fonts set text too; the letter-less display fonts are offered on the timer and clock panels only.
        options={FONTS.filter((f) => !f.digitsOnly).map((f) => ({ value: f.id, label: f.name, group: f.group ?? 'Fonts', font: f.stack }))}
        onChange={onChange}
      />
    </Row>
  );
}

const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`;

/** Space the solve videos take on this device, and a way to free it. */
function VideoStorageRow() {
  const usage = useLiveQuery(videoUsage, []);
  const ask = useAsk();
  if (!usage) return null;
  const clear = async () => {
    const yes = await ask.confirm({
      title: 'Delete solve videos',
      message: `Delete all ${usage.count} solve videos? The solves stay; this cannot be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (yes) void db.videos.clear();
  };
  return (
    <Row
      label="Solve videos"
      hint={
        usage.count
          ? `${usage.count} video${usage.count === 1 ? '' : 's'}, ${megabytes(usage.bytes)}, kept on this device only.`
          : 'No videos yet. Turn on Camera in Plugins to film your solves.'
      }
    >
      <button type="button" className="danger-button" disabled={!usage.count} onClick={() => void clear()}>
        <Icon name="trash" /> Delete all
      </button>
    </Row>
  );
}
