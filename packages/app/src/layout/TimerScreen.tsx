import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from '../components/Modal.js';
import { ContextMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { isConfigurable } from './panel-options.js';
import { CARD_IDS, PANEL_IDS, addSpacer, isSpacer, panelName, removePanel, normalise, type Node, type PanelId, type Path, type Side } from './model.js';
import { useGestures, type Drag, type Gestures } from './useGestures.js';
import { useStacked } from './useStacked.js';
import './TimerScreen.css';

interface Props {
  /** The content of each panel on screen; a panel whose node is empty (false, null) is not shown. */
  nodes: Partial<Record<PanelId, ReactNode>>;
  /** The stored layout tree; null, undefined or anything that is not a tree means the default. */
  layout: unknown;
  onLayout: (layout: Node) => void;
  editing: boolean;
  onDone: () => void;
  /** Takes a panel off the screen (the timer cannot be removed). */
  /** Removes a panel; for a spacer (which lives only in the tree) `layout` is the tree without it. */
  onRemove: (id: PanelId, layout?: Node) => void;
  /** A panel's own actions, first in its right-click menu (Copy scramble, Next…). */
  panelMenus?: Partial<Record<PanelId, readonly ContextMenuEntry[]>>;
  /** Brings a removed panel back; the layout finds it a place. */
  onRestore: (id: PanelId) => void;
  /** Default arrangement with every panel shown. */
  onReset: () => void;
  /** Opens the options of a configurable panel (cog in edit mode, or right-click › Configure). */
  onConfigure?: (id: PanelId) => void;
  /** Starts editing the layout (right-click › Edit layout). */
  onEdit?: () => void;
}

/** Cards keep the class that sizes their content. */
const removable = (id: PanelId) => id !== 'timer' && id !== 'camera';

const PANEL_CLASS: Partial<Record<PanelId, string>> = {
  camera: 'card camera-card',
  preview: 'card preview-card',
  trend: 'card chart-card',
  histogram: 'card chart-card',
  clock: 'card panel-pad',
  stats: 'card panel-pad',
  times: 'card panel-pad',
};


const HINT =
  "Drag a panel's title bar onto another panel's side to dock it there, or onto its middle to swap. Drag the lines between panels to resize.";

/**
 * The timer screen: panels tiled by a split tree that always fills the space,
 * and the editor for rearranging them. On a phone-sized screen it falls back
 * to the plain stacked page and ignores the layout.
 */
export function TimerScreen({ nodes, layout: stored, onLayout, editing, onDone, onRemove, onRestore, onReset, onConfigure, onEdit, panelMenus }: Props) {
  const stacked = useStacked();
  const key = PANEL_IDS.filter((id) => nodes[id]).join(',');
  const visible = useMemo(() => (key ? (key.split(',') as PanelId[]) : []), [key]);
  const layout = useMemo(() => normalise(stored, visible), [stored, visible]);

  if (stacked) return <StackedScreen nodes={nodes} />;
  if (!layout) return null;
  return (
    <TreeScreen
      nodes={nodes}
      layout={layout}
      onLayout={onLayout}
      editing={editing}
      onDone={onDone}
      onRemove={onRemove}
      onRestore={onRestore}
      onReset={onReset}
      panelMenus={panelMenus}
      onConfigure={onConfigure}
      onEdit={onEdit}
    />
  );
}

/** The original single-column page, used below the phone breakpoint. */
function StackedScreen({ nodes }: { nodes: Props['nodes'] }) {
  const cards = CARD_IDS.filter((id) => nodes[id]);
  return (
    <div className="workspace">
      <section className="timer-column">
        {nodes.scramble || <div aria-hidden="true" />}
        {nodes.timer}
        {cards.length > 0 && (
          <div className="panels">
            {cards.map((id) => (
              <div key={id} className={PANEL_CLASS[id]}>
                {nodes[id]}
              </div>
            ))}
          </div>
        )}
      </section>
      <aside className="sidebar">
        {nodes.stats}
        {nodes.times}
      </aside>
    </div>
  );
}

interface TreeProps extends Pick<
  Props,
  'nodes' | 'onDone' | 'onLayout' | 'editing' | 'onRemove' | 'onRestore' | 'onReset' | 'onConfigure' | 'onEdit' | 'panelMenus'
> {
  layout: Node;
}

interface Context {
  nodes: Props['nodes'];
  editing: boolean;
  gestures: Gestures;
  dragging: PanelId | null;
  /** The panel just brought back, shown highlighted for a moment. */
  flash: PanelId | null;
  onDone: () => void;
  /** Removes a panel; for a spacer (which lives only in the tree) `layout` is the tree without it. */
  onRemove: (id: PanelId, layout?: Node) => void;
  onConfigure?: (id: PanelId) => void;
  onMenu: (id: PanelId, x: number, y: number) => void;
}

function TreeScreen({ nodes, layout, onLayout, editing, onDone, onRemove: removeFixed, onRestore, onReset, onConfigure, onEdit, panelMenus }: TreeProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const gestures = useGestures({ rootRef, layout, onCommit: onLayout });
  const { drag, draft, cancel } = gestures;

  // Escape abandons a gesture first, then leaves the editor (unless a dialog has the key).
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (document.querySelector('.add-menu')) return; // the Add panel menu takes this Escape
      if (!cancel()) onDone();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, onDone, cancel]);

  const [flash, setFlash] = useState<PanelId | null>(null);
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(timer);
  }, [flash]);
  const removed = PANEL_IDS.filter((id) => removable(id) && !nodes[id]);
  // A spacer only lives in the tree; the other panels are switched off in the settings.
  const onRemove = (id: PanelId) => {
    if (!isSpacer(id)) return removeFixed(id);
    const rest = removePanel(layout, id);
    if (rest) removeFixed(id, rest);
  };
  const spacer = (beside?: PanelId) => {
    onLayout(addSpacer(layout, beside));
  };
  const restore = (id: PanelId) => {
    onRestore(id);
    setFlash(id);
  };

  const [menu, setMenu] = useState<{ id: PanelId; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const onMenu = (id: PanelId, x: number, y: number) => setMenu({ id, x, y });
  const ctx: Context = { nodes, editing, gestures, dragging: drag?.id ?? null, flash, onDone, onRemove, onConfigure, onMenu };
  const className = ['workspace-tree', editing && 'editing', drag && 'is-dragging'].filter(Boolean).join(' ');

  return (
    <>
      <div ref={rootRef} className={className}>
        <NodeView node={draft ?? layout} path={[]} ctx={ctx} />
        {editing && drag && <EdgeStrips active={drag.drop?.kind === 'edge' ? drag.drop.side : null} />}
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={[
            ...(panelMenus?.[menu.id]?.length ? [...panelMenus[menu.id]!, { kind: 'separator' as const }] : []),
            { kind: 'label', label: panelName(menu.id) },
            ...(onConfigure && isConfigurable(menu.id) ? [{ label: 'Configure…', onSelect: () => onConfigure(menu.id) }] : []),
            ...(onEdit ? [{ label: 'Edit layout', onSelect: onEdit }] : []),
            ...(removable(menu.id)
              ? [{ kind: 'separator' as const }, { label: `Remove ${panelName(menu.id)}`, danger: true, onSelect: () => onRemove(menu.id) }]
              : []),
          ]}
          onClose={closeMenu}
        />
      )}
      {editing && drag && <DropOverlay drag={drag} />}
      {editing && (
        <div className="layout-bar card" role="toolbar" aria-label="Edit layout">
          <p className="layout-hint">{HINT}</p>
          <AddPanel removed={removed} onRestore={restore} onSpacer={() => spacer()} />
          <button type="button" className="ghost" onClick={onReset} title="Back to the default arrangement (you can undo)">
            Defaults
          </button>
          <button type="button" className="primary" onClick={onDone}>
            Done
          </button>
        </div>
      )}
    </>
  );
}

function NodeView({ node, path, ctx }: { node: Node; path: Path; ctx: Context }) {
  if (node.kind === 'panel') {
    const { id } = node;
    const dim = ctx.dragging === id ? ' dragging' : '';
    return (
      <>
        <div
          className={`panel panel-${id} ${isSpacer(id) ? 'panel-spacer' : (PANEL_CLASS[id] ?? '')}${dim}${ctx.flash === id ? ' flash' : ''}`}
          data-panel={id}
          inert={ctx.editing}
          onContextMenu={
            ctx.editing
              ? undefined
              : (e) => {
                  // Content with a menu of its own (a solve in the times list) has already taken this click.
                  if (e.defaultPrevented) return;
                  e.preventDefault();
                  ctx.onMenu(id, e.clientX, e.clientY);
                }
          }
        >
          {ctx.nodes[id]}
        </div>
        {ctx.editing && <PanelChrome id={id} ctx={ctx} />}
      </>
    );
  }
  return (
    <div className={`split split-${node.dir}`}>
      {node.children.map((child, i) => {
        const childPath = [...path, i];
        const style: CSSProperties = { flex: `${node.sizes[i]} 1 0px` };
        return (
          <div className="tile" key={keyOf(child)} style={style}>
            <NodeView node={child} path={childPath} ctx={ctx} />
            {ctx.editing && i < node.children.length - 1 && (
              <Divider
                dir={node.dir}
                path={path}
                index={i}
                value={node.sizes[i]!}
                resizing={ctx.gestures.resizing === path.join('.') + '/' + i}
                gestures={ctx.gestures}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A stable key: the panel it holds, or the first panel inside a split. */
const keyOf = (node: Node): string => (node.kind === 'panel' ? node.id : `split:${keyOf(node.children[0]!)}`);

function Divider(props: {
  dir: 'row' | 'col';
  path: Path;
  index: number;
  value: number;
  resizing: boolean;
  gestures: Gestures;
}) {
  const { dir, path, index, value, resizing, gestures } = props;
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={dir === 'row' ? 'vertical' : 'horizontal'}
      aria-label="Resize panels"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      className={`divider divider-${dir}${resizing ? ' active' : ''}`}
      {...gestures.dividerProps(path, index, dir)}
    />
  );
}

/** The chrome over one panel: a title bar to drag, and a dashed outline. */
function PanelChrome({ id, ctx }: { id: PanelId; ctx: Context }) {
  const name = panelName(id);
  return (
    <div className={`panel-edit${ctx.dragging === id ? ' dragging' : ''}`}>
      <div
        role="button"
        tabIndex={0}
        className="panel-handle"
        aria-label={`${name}: arrow keys dock it toward a neighbour, Shift and arrow keys move a divider, Enter finishes`}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            ctx.onDone();
          } else if ((e.key === 'Delete' || e.key === 'Backspace') && removable(id)) {
            e.preventDefault();
            ctx.onRemove(id);
          } else ctx.gestures.onTitleKey(id)(e);
        }}
        {...ctx.gestures.titleProps(id)}
      >
        <Icon name="grip" size={14} />
        <span>{name}</span>
      </div>
      {ctx.onConfigure && isConfigurable(id) && (
        <div
          role="button"
          tabIndex={0}
          className="panel-close panel-config"
          aria-label={`Configure ${name}`}
          title={`Configure ${name}`}
          onClick={() => ctx.onConfigure?.(id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              ctx.onConfigure?.(id);
            }
          }}
        >
          <Icon name="settings" size={14} />
        </div>
      )}
      {removable(id) && (
        <div
          role="button"
          tabIndex={0}
          className="panel-close"
          aria-label={`Remove ${name}`}
          title={`Remove ${name}`}
          onClick={() => ctx.onRemove(id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              ctx.onRemove(id);
            }
          }}
        >
          <Icon name="close" size={14} />
        </div>
      )}
    </div>
  );
}

/** A small menu of the panels that are currently removed. */
function AddPanel({ removed, onRestore, onSpacer }: { removed: PanelId[]; onRestore: (id: PanelId) => void; onSpacer: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as globalThis.Node) && setOpen(false);
    window.addEventListener('pointerdown', away);
    return () => window.removeEventListener('pointerdown', away);
  }, [open]);

  return (
    <div
      ref={ref}
      className="add-panel"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.preventDefault();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="ghost"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        Add panel
      </button>
      {open && (
        <div className="add-menu card" role="menu" aria-label="Panels to add">
          <button
            type="button"
            role="menuitem"
            className="ghost"
            onClick={() => {
              onSpacer();
              setOpen(false);
            }}
          >
            Spacer
          </button>
          {removed.map((id) => (
            <button
              key={id}
              type="button"
              role="menuitem"
              className="ghost"
              onClick={() => {
                onRestore(id);
                setOpen(false);
              }}
            >
              {panelName(id)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const SIDES: Side[] = ['left', 'right', 'top', 'bottom'];

/** Thin docking strips along the workspace's outer edges, shown while dragging. */
function EdgeStrips({ active }: { active: Side | null }) {
  return (
    <>
      {SIDES.map((side) => (
        <div key={side} className={`edge-strip edge-${side}${active === side ? ' active' : ''}`} aria-hidden="true" />
      ))}
    </>
  );
}

const fixed = (b: { left: number; top: number; width: number; height: number }): CSSProperties => b;

/** What is under a dragging panel: the drop zones of the target, the area it would take, and the title chip. */
function DropOverlay({ drag }: { drag: Drag }) {
  const { drop } = drag;
  return (
    <>
      {drop?.kind === 'panel' && (
        <div className="drop-zones" style={fixed(drop.target_box)} aria-hidden="true">
          {SIDES.map((side) => (
            <i key={side} className={`zone zone-${side}${drop.zone === side ? ' active' : ''}`} />
          ))}
          <i className={`zone zone-center${drop.zone === 'center' ? ' active' : ''}`} />
        </div>
      )}
      {drop && <div className="drop-preview" style={fixed(drop.preview)} aria-hidden="true" />}
      <div className="drag-chip" style={{ left: drag.x + 14, top: drag.y + 14 }} aria-hidden="true">
        <Icon name="grip" size={14} />
        {panelName(drag.id)}
      </div>
    </>
  );
}
