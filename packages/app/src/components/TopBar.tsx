import { useState } from "react";
import { ContextMenu, type ContextMenuEntry } from "./ContextMenu.js";
import type { EventId } from "@cube/timer";
import type { SessionRow } from "../data/db.js";
import { EVENTS } from "../events.js";
import { shortcutLabel } from "../commands.js";
import { APP_VERSION } from "../version.js";

import { Icon, type IconName } from "./Modal.js";
import { Select } from "./Select.js";
import "./TopBar.css";
import type { SelectOption } from "./Select.js";


const EVENT_GROUPS: Record<string, string> = {
  "333": "Cubes",
  "222": "Cubes",
  "444": "Cubes",
  "555": "Cubes",
  "666": "Big cubes",
  "777": "Big cubes",
  clock: "Other puzzles",
  minx: "Other puzzles",
  pyram: "Other puzzles",
  skewb: "Other puzzles",
  sq1: "Other puzzles",
};

/** Common events first, grouped; the rest under one heading. */
const EVENT_OPTIONS: readonly SelectOption[] = EVENTS.map((e) => ({
  value: e.id,
  label: e.name,
  group: EVENT_GROUPS[e.id] ?? "One-handed, blind, FMC",
})).sort((a, b) => groupRank(a.group) - groupRank(b.group));

function groupRank(g: string): number {
  return [
    "Cubes",
    "Big cubes",
    "Other puzzles",
    "One-handed, blind, FMC",
  ].indexOf(g);
}

/** The scramble type picker: shown on the timer screen only, first in the row as in csTimer. */
export interface ScrambleTypePicker {
  value: string;
  options: readonly SelectOption[];
  onChange: (id: string) => void;
  title: string;
}

interface Props {

  event: EventId;
  sessions: readonly SessionRow[];
  current: SessionRow;
  onEvent: (event: EventId) => void;
  onSession: (id: string) => void;
  onNewSession: () => void;
  onRenameSession: () => void;
  onDeleteSession: () => void;

  scrambleType?: ScrambleTypePicker;
  /** Show the puzzle, session and cube pickers; off on pages they do nothing for (Insights picks its own event). */
  pickers?: boolean;
  onPalette: () => void;
  onTrainer: () => void;
  trainerActive?: boolean;
  onDownloads: () => void;
  onSettings: () => void;
  /** Settings › Appearance (themes, with a link to the theme store). */
  onAppearance: () => void;
  /** The home page's address, for the logo link. */
  homeHref: string;

  /** Whether the layout editor is open; undefined where there is no layout to edit (other views, phones). */
  layoutEditing?: boolean;
  onEditLayout: () => void;
}

export function TopBar({

  event,
  sessions,
  current,
  onEvent,
  onSession,
  onNewSession,
  onRenameSession,
  onDeleteSession,

  scrambleType,
  pickers = true,
  onPalette,
  onTrainer,
  trainerActive = false,
  onDownloads,
  onSettings,
  onAppearance,
  homeHref,

  layoutEditing,
  onEditLayout,
}: Props) {
  const forEvent = sessions.filter((s) => s.event === event);
  // Right-click works on the pickers too, as on any Plasma widget.
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuEntry[] } | null>(null);
  const openMenu = (items: ContextMenuEntry[]) => (e: React.MouseEvent) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items });
  };
  return (
    <header className="topbar">
      {/* Left: the logo (home, a real link) and the pages, as on any modern site. */}
      <nav className="topbar-nav" aria-label="Pages">
        <a
          className="brand"
          href={homeHref}
          title="cpTimer: back to the timer"
        >
          <img className="brand-mark" src="/icon.svg" alt="" />
          <span className="brand-name">cpTimer</span>
          <span className="brand-version" aria-label={`Version ${APP_VERSION}`}>v{APP_VERSION}</span>
        </a>

      </nav>

      <div className="topbar-controls" hidden={!pickers}>
        {scrambleType && (
          <Select
            className="select-scramble-type"
            label="Scramble type"
            title={scrambleType.title}
            value={scrambleType.value}
            options={scrambleType.options}
            onChange={scrambleType.onChange}
          />
        )}
        <Select
          className="select-event"
          label="Puzzle"
          title={`Puzzle: ${EVENT_OPTIONS.find((o) => o.value === event)?.label ?? event}`}
          value={event}
          options={EVENT_OPTIONS}
          onChange={onEvent}
        />
        <div
          className="session-group"
          onContextMenu={openMenu([
            { kind: 'label', label: current.name },
            { label: 'New session…', onSelect: onNewSession },
            { label: 'Rename…', onSelect: onRenameSession },
            { kind: 'separator' },
            { label: 'Delete session', danger: true, onSelect: onDeleteSession },
          ])}
        >
          <Select
            className="select-session"
            label="Session"
            value={current.id}
            options={forEvent.map((s) => ({ value: s.id, label: s.name }))}
            title={`Session: ${current.name}`}
            onChange={onSession}
          />
          <button
            type="button"
            className="icon-button session-add"
            aria-label="New session"
            title="New session"
            onClick={onNewSession}
          >
            <Icon name="plus" />
          </button>
        </div>

      </div>

      {/* Right: search and the app's own settings. */}
      <div className="topbar-actions">
        <button type="button" className="topbar-search" onClick={onPalette} title={`Search commands (${shortcutLabel("Mod+K")})`}>
          <Icon name="search" />
          <span className="search-label">Search</span>
          <kbd>{shortcutLabel("Mod+K")}</kbd>
        </button>
        {layoutEditing !== undefined && (
          <ActionButton icon="layout" label="Edit layout" pressed={layoutEditing} onClick={onEditLayout} />
        )}
        <ActionButton icon="target" label="OLL / PLL / F2L trainer" pressed={trainerActive} onClick={onTrainer} />
        <ActionButton icon="download" label="Apps & downloads" onClick={onDownloads} />
        <ActionButton icon="palette" label="Appearance" onClick={onAppearance} />
        <ActionButton icon="settings" label="Settings" shortcut="Mod+," onClick={onSettings} />
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </header>
  );
}

/** One square button in the corner block. */
function ActionButton({
  icon,
  label,
  shortcut,
  pressed,
  onClick,
}: {
  icon: IconName;
  label: string;
  shortcut?: string;
  pressed?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="icon-button action-button"
      aria-label={label}
      title={shortcut ? `${label} (${shortcutLabel(shortcut)})` : label}
      aria-pressed={pressed}
      onClick={onClick}
    >
      <Icon name={icon} />
    </button>
  );
}

export type View = "timer" | "trainer" | "insights" | "store";
