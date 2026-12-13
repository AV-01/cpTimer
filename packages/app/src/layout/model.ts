/**
 * The timer screen's layout as a tiling tree, like an IDE or a tiling window
 * manager: a panel, or a split of two or more nodes side by side (`row`) or
 * stacked (`col`) with their shares of the space. It always fills the
 * workspace, so there are no gaps and no way to drop a panel somewhere invalid.
 *
 * Everything here is pure and deterministic, so the rules are unit-tested
 * without a browser.
 *
 * Invariants (kept by `tidy`, which every operation ends with):
 *  - a split has at least two children, and one share per child;
 *  - shares are positive and sum to 1;
 *  - a split never directly contains a split of its own direction;
 *  - every panel appears once.
 *
 * Spacers (as in a KDE Plasma panel) are empty panels that only take up room.
 * There can be any number of them, each with its own id (`spacer-1`, …); they
 * live only in the tree, so removing one just takes it out.
 */

import type { FeatureId } from '../features.js';

/** Highest priority first; also the order in which hidden panels come back. */
/** Persisted panel ids remain recognised so old backups can be read and their retired cards dropped safely. */
export const PANEL_IDS = ['timer', 'scramble', 'stats', 'times', 'camera', 'preview', 'trend', 'histogram', 'clock'] as const;
/** The panels with content; each appears at most once. */
export type FixedPanelId = (typeof PANEL_IDS)[number];
export type SpacerId = `spacer-${number}`;
export type PanelId = FixedPanelId | SpacerId;

/** Panels actually exposed by the MVP UI. */
export const MVP_PANEL_IDS = ['timer', 'scramble', 'stats', 'times', 'camera'] as const satisfies readonly FixedPanelId[];

const SPACER = /^spacer-[1-9]\d{0,3}$/;
export const isSpacer = (id: string): id is SpacerId => SPACER.test(id);

export const CARD_IDS: readonly FixedPanelId[] = ['camera', 'preview'];

/** The optional feature (see features.ts) that shows each optional card. */
export const CARD_FEATURE: Partial<Record<PanelId, FeatureId>> = {
  preview: 'preview',
};

export const PANEL_NAMES: Record<FixedPanelId, string> = {
  timer: 'Timer',
  scramble: 'Scramble',
  stats: 'Statistics',
  times: 'Times',
  camera: 'Camera',
  preview: 'Scramble preview',
  trend: 'Trend chart',
  histogram: 'Histogram',
  clock: 'Clock',
};

export const panelName = (id: PanelId): string => (isSpacer(id) ? 'Spacer' : PANEL_NAMES[id]);

export type Dir = 'row' | 'col';
export type Side = 'left' | 'right' | 'top' | 'bottom';
export type Zone = Side | 'center';

export interface PanelNode {
  kind: 'panel';
  id: PanelId;
}
export interface SplitNode {
  kind: 'split';
  dir: Dir;
  children: Node[];
  sizes: number[];
}
export type Node = PanelNode | SplitNode;
export type LayoutTree = Node;
/** Child indexes from the root down to a node. */
export type Path = readonly number[];

const leaf = (id: PanelId): PanelNode => ({ kind: 'panel', id });
const split = (dir: Dir, children: Node[], sizes: number[]): SplitNode => ({ kind: 'split', dir, children, sizes });

const dirOf = (side: Side): Dir => (side === 'left' || side === 'right' ? 'row' : 'col');
const isBefore = (side: Side) => side === 'left' || side === 'top';
const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);

// ---- reading ------------------------------------------------------------------

export const panelIds = (node: Node): PanelId[] =>
  node.kind === 'panel' ? [node.id] : node.children.flatMap(panelIds);

export function nodeAt(tree: Node, path: Path): Node | null {
  let node: Node = tree;
  for (const i of path) {
    if (node.kind !== 'split' || !node.children[i]) return null;
    node = node.children[i]!;
  }
  return node;
}

export function pathTo(tree: Node, id: PanelId): number[] | null {
  if (tree.kind === 'panel') return tree.id === id ? [] : null;
  for (let i = 0; i < tree.children.length; i++) {
    const rest = pathTo(tree.children[i]!, id);
    if (rest) return [i, ...rest];
  }
  return null;
}

/**
 * True when the layout starts with a sidebar on the left: a row whose first
 * part holds neither the timer nor the scramble. The top bar's corner group
 * then lines up with it, as csTimer's logo sits over its stats column.
 */
export const hasLeftRail = (tree: Node | null): boolean =>
  tree?.kind === 'split' &&
  tree.dir === 'row' &&
  !panelIds(tree.children[0]!).some((id) => id === 'timer' || id === 'scramble');

const PANEL_SET: ReadonlySet<string> = new Set(PANEL_IDS);

/** True for a well-formed tree (anything else, such as the old rectangle layout, is not a layout). */
export function isLayoutTree(value: unknown): value is Node {
  const seen = new Set<string>();
  const check = (v: unknown): boolean => {
    if (typeof v !== 'object' || v === null) return false;
    const n = v as Record<string, unknown>;
    if (n.kind === 'panel') {
      if (typeof n.id !== 'string' || !(PANEL_SET.has(n.id) || isSpacer(n.id)) || seen.has(n.id)) return false;
      seen.add(n.id);
      return true;
    }
    return (
      n.kind === 'split' &&
      (n.dir === 'row' || n.dir === 'col') &&
      Array.isArray(n.children) &&
      n.children.length >= 2 &&
      Array.isArray(n.sizes) &&
      n.sizes.length === n.children.length &&
      n.sizes.every((s) => typeof s === 'number' && Number.isFinite(s) && s > 0) &&
      n.children.every(check)
    );
  };
  return check(value);
}

// ---- keeping the tree tidy -----------------------------------------------------------

const normSizes = (sizes: number[]): number[] => {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (Math.abs(total - 1) < 1e-9) return sizes;
  return total > 0 ? sizes.map((s) => s / total) : sizes.map(() => 1 / sizes.length);
};

/** Merges same-direction splits into their parent, unwraps one-child splits, and renormalises shares. */
function tidy(node: Node): Node {
  if (node.kind === 'panel') return node;
  const children: Node[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, i) => {
    const t = tidy(child);
    const share = node.sizes[i]!;
    if (t.kind === 'split' && t.dir === node.dir) {
      t.children.forEach((grand, j) => {
        children.push(grand);
        sizes.push(share * t.sizes[j]!);
      });
    } else {
      children.push(t);
      sizes.push(share);
    }
  });
  return children.length === 1 ? children[0]! : split(node.dir, children, normSizes(sizes));
}

/** The tree without `id`; its space goes to the sibling before it (or after it, if it was first). */
export function removePanel(node: Node, id: PanelId): Node | null {
  if (node.kind === 'panel') return node.id === id ? null : node;
  const at = node.children.findIndex((c) => panelIds(c).includes(id));
  if (at < 0) return node;
  const child = removePanel(node.children[at]!, id);
  const children = [...node.children];
  const sizes = [...node.sizes];
  if (child) {
    children[at] = child;
  } else {
    sizes[at > 0 ? at - 1 : 1]! += sizes[at]!;
    children.splice(at, 1);
    sizes.splice(at, 1);
  }
  return tidy(split(node.dir, children, sizes));
}

function replaceAt(tree: Node, path: Path, next: Node): Node {
  if (path.length === 0) return next;
  if (tree.kind !== 'split') return tree;
  const [i, ...rest] = path;
  const children = [...tree.children];
  children[i!] = replaceAt(children[i!]!, rest, next);
  return split(tree.dir, children, tree.sizes);
}

// ---- default layout ------------------------------------------------------------------

const SIDEBAR_SHARE = 0.22;
const column = (dir: Dir, parts: [Node | null, number][]): Node | null => {
  const present = parts.filter((p): p is [Node, number] => p[0] !== null);
  if (present.length === 0) return null;
  return present.length === 1
    ? present[0]![0]
    : split(
        dir,
        present.map((p) => p[0]),
        normSizes(present.map((p) => p[1])),
      );
};

/**
 * csTimer's look, which most cubers already know: a sidebar on the left with
 * statistics over the times list; to its right the scramble on top and timer
 * prominent, with the built-in camera panel to its right.
 */
export function defaultLayout(visible: readonly PanelId[]): Node | null {
  const has = (id: PanelId) => visible.includes(id);
  const maybe = (id: PanelId): Node | null => (has(id) ? leaf(id) : null);
  const main = column('col', [
    // Two lines of a 3x3 scramble; a longer one shrinks to fit (csTimer's auto size).
    [maybe('scramble'), 0.12],
    [column('row', [
      [maybe('timer'), 0.68],
      [maybe('camera'), 0.32],
    ]), 0.88],
  ]);
  const sidebar = column('col', [
    // Room for csTimer's five rows (time, mo3, ao5, ao12, ao100) and the footer.
    [maybe('stats'), 0.4],
    [maybe('times'), 0.6],
  ]);
  const root = column('row', [
    [sidebar, SIDEBAR_SHARE],
    [main, 1 - SIDEBAR_SHARE],
  ]);
  if (!root) return null;
  const base = tidy(root);
  const fixed = new Set<PanelId>(['scramble', 'timer', 'camera', 'stats', 'times']);
  return visible.filter((id): id is FixedPanelId => !fixed.has(id) && !isSpacer(id)).reduce((tree, id) => addPanel(tree, id), base);
}

// ---- docking -------------------------------------------------------------------------

/**
 * Puts `id` beside `targetId` on `side`. Inside a split of the same direction
 * it joins as an equal share; otherwise it takes half of the target's space.
 */
function insertBeside(tree: Node, targetId: PanelId, id: PanelId, side: Side): Node {
  const dir = dirOf(side);
  const before = isBefore(side);
  const go = (node: Node): Node => {
    if (node.kind === 'panel') {
      return node.id === targetId ? split(dir, before ? [leaf(id), node] : [node, leaf(id)], [0.5, 0.5]) : node;
    }
    const at = node.children.findIndex((c) => c.kind === 'panel' && c.id === targetId);
    if (at >= 0 && node.dir === dir) {
      const index = before ? at : at + 1;
      const share = 1 / (node.children.length + 1);
      const children = [...node.children];
      children.splice(index, 0, leaf(id));
      const sizes = node.sizes.map((s) => s * (1 - share));
      sizes.splice(index, 0, share);
      return split(node.dir, children, sizes);
    }
    return split(node.dir, node.children.map(go), node.sizes);
  };
  return tidy(go(tree));
}

export const EDGE_SHARE: Record<Dir, number> = { row: 0.24, col: 0.2 };

/** Puts `id` as a full-width or full-height strip along one edge of the whole workspace. */
function attachAtEdge(tree: Node, id: PanelId, side: Side): Node {
  const dir = dirOf(side);
  const before = isBefore(side);
  const share = EDGE_SHARE[dir];
  if (tree.kind === 'split' && tree.dir === dir) {
    const sizes = tree.sizes.map((s) => s * (1 - share));
    const children = [...tree.children];
    if (before) {
      children.unshift(leaf(id));
      sizes.unshift(share);
    } else {
      children.push(leaf(id));
      sizes.push(share);
    }
    return tidy(split(dir, children, sizes));
  }
  return tidy(
    split(dir, before ? [leaf(id), tree] : [tree, leaf(id)], before ? [share, 1 - share] : [1 - share, share]),
  );
}

const swapPanels = (node: Node, a: PanelId, b: PanelId): Node =>
  node.kind === 'panel'
    ? leaf(node.id === a ? b : node.id === b ? a : node.id)
    : split(
        node.dir,
        node.children.map((c) => swapPanels(c, a, b)),
        node.sizes,
      );

/**
 * Moves `dragId` next to `targetId`: onto a side to dock there, onto the
 * middle to swap places (each keeps the other's size). Dropping on itself, or
 * naming a panel that is not in the tree, changes nothing.
 */
export function dockPanel(tree: Node, dragId: PanelId, targetId: PanelId, zone: Zone): Node {
  const ids = panelIds(tree);
  if (dragId === targetId || !ids.includes(dragId) || !ids.includes(targetId)) return tree;
  if (zone === 'center') return swapPanels(tree, dragId, targetId);
  const rest = removePanel(tree, dragId);
  return rest ? insertBeside(rest, targetId, dragId, zone) : tree;
}

/** Docks `dragId` along an outer edge of the workspace, as a full-height column or full-width row. */
export function dockAtEdge(tree: Node, dragId: PanelId, side: Side): Node {
  if (!panelIds(tree).includes(dragId)) return tree;
  const rest = removePanel(tree, dragId);
  return rest ? attachAtEdge(rest, dragId, side) : tree;
}

// ---- resizing -------------------------------------------------------------------------

/** The size of the whole workspace in nominal cells; minimum sizes are measured in these. */
const NOMINAL: Record<Dir, number> = { row: 24, col: 12 };

export const MIN_CELLS: Record<FixedPanelId, { w: number; h: number }> = {
  timer: { w: 8, h: 4 },
  scramble: { w: 6, h: 1 },
  stats: { w: 5, h: 2 },
  times: { w: 5, h: 3 },
  camera: { w: 4, h: 3 },
  preview: { w: 4, h: 3 },
  trend: { w: 4, h: 3 },
  histogram: { w: 4, h: 3 },
  clock: { w: 3, h: 2 },
};

const SPACER_CELLS = { w: 1, h: 1 };
const minOf = (id: PanelId) => (isSpacer(id) ? SPACER_CELLS : MIN_CELLS[id]);

/** The least a node needs along an axis: its children add up along the split, and the biggest need wins across it. */
function minCells(node: Node, axis: Dir): number {
  if (node.kind === 'panel') return axis === 'row' ? minOf(node.id).w : minOf(node.id).h;
  const needs = node.children.map((c) => minCells(c, axis));
  return node.dir === axis ? needs.reduce((a, b) => a + b, 0) : Math.max(...needs);
}

/** How many nominal cells the node at `path` spans along an axis. */
function cellsAt(tree: Node, path: Path, axis: Dir): number {
  let cells = NOMINAL[axis];
  let node: Node = tree;
  for (const i of path) {
    if (node.kind !== 'split') break;
    if (node.dir === axis) cells *= node.sizes[i]!;
    node = node.children[i]!;
  }
  return cells;
}

/**
 * Moves the divider between children `index` and `index + 1` of the split at
 * `path` by `delta` (a fraction of the split), never squeezing either side
 * below its minimum. If the two cannot both meet their minimum, nothing moves.
 */
export function resizeDivider(tree: Node, path: Path, index: number, delta: number): Node {
  const node = nodeAt(tree, path);
  if (!node || node.kind !== 'split' || index < 0 || index + 1 >= node.children.length) return tree;
  const total = cellsAt(tree, path, node.dir);
  const minA = minCells(node.children[index]!, node.dir) / total;
  const minB = minCells(node.children[index + 1]!, node.dir) / total;
  const pair = node.sizes[index]! + node.sizes[index + 1]!;
  const sizes = [...node.sizes];
  // A side already under its minimum (a docked panel can start there) may not shrink further, but is never pulled.
  const a = sizes[index]!;
  sizes[index] = clamp(a + delta, Math.min(minA, a), Math.max(pair - minB, a));
  sizes[index + 1] = pair - sizes[index]!;
  return replaceAt(tree, path, split(node.dir, node.children, sizes));
}

/** Gives every child of the split at `path` the same share. */
export function equaliseSplit(tree: Node, path: Path): Node {
  const node = nodeAt(tree, path);
  if (!node || node.kind !== 'split') return tree;
  return replaceAt(
    tree,
    path,
    split(
      node.dir,
      node.children,
      node.sizes.map(() => 1 / node.sizes.length),
    ),
  );
}

// ---- keyboard navigation -------------------------------------------------------------------

/** The panel next to `id` in a direction: the nearest one across a divider in that direction, if any. */
export function neighbour(tree: Node, id: PanelId, side: Side): PanelId | null {
  const path = pathTo(tree, id);
  if (!path) return null;
  const dir = dirOf(side);
  const step = isBefore(side) ? -1 : 1;
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const parent = nodeAt(tree, path.slice(0, depth));
    if (parent?.kind !== 'split' || parent.dir !== dir) continue;
    const next = parent.children[path[depth]! + step];
    if (!next) continue;
    // Go down to the panel nearest the one we came from (across a split, the biggest).
    let node: Node = next;
    while (node.kind === 'split') {
      if (node.dir === dir) node = step < 0 ? node.children.at(-1)! : node.children[0]!;
      else node = node.children[node.sizes.indexOf(Math.max(...node.sizes))]!; // across: the biggest
    }
    return node.id;
  }
  return null;
}

/** The divider on one side of `id` (the nearest one up the tree), as a split path and index. */
export function dividerToward(tree: Node, id: PanelId, side: Side): { path: number[]; index: number } | null {
  const path = pathTo(tree, id);
  if (!path) return null;
  const step = isBefore(side) ? -1 : 1;
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const parent = nodeAt(tree, path.slice(0, depth));
    if (parent?.kind !== 'split' || parent.dir !== dirOf(side)) continue;
    const at = path[depth]!;
    const index = step < 0 ? at - 1 : at;
    if (index >= 0 && index + 1 < parent.children.length) return { path: path.slice(0, depth), index };
  }
  return null;
}

/** The keyboard move: dock beside the neighbour in that direction, or onto the workspace edge if there is none. */
export function movePanel(tree: Node, id: PanelId, side: Side): Node {
  const target = neighbour(tree, id, side);
  if (target) return dockPanel(tree, id, target, side);
  const dir = dirOf(side);
  const edge = isBefore(side) ? 0 : tree.kind === 'split' ? tree.children.length - 1 : 0;
  const atEdge =
    tree.kind === 'split' &&
    tree.dir === dir &&
    (tree.children[edge] as Node).kind === 'panel' &&
    (tree.children[edge] as PanelNode).id === id;
  return atEdge || tree.kind === 'panel' ? tree : dockAtEdge(tree, id, side);
}

// ---- repairing a stored layout --------------------------------------------------------------

/** Where a panel that is not in the tree goes: cards join the card row, stats and times the sidebar. */
function addPanel(tree: Node, id: FixedPanelId): Node {
  const present = new Set(panelIds(tree));
  if (id === 'camera') {
    return present.has('timer') ? insertBeside(tree, 'timer', id, 'right') : attachAtEdge(tree, id, 'right');
  }
  if (CARD_IDS.includes(id)) {
    const lastCard = CARD_IDS.filter((c) => present.has(c)).at(-1);
    if (lastCard) return insertBeside(tree, lastCard, id, 'right');
    return present.has('timer') ? insertBeside(tree, 'timer', id, 'bottom') : attachAtEdge(tree, id, 'bottom');
  }
  if (id === 'stats' || id === 'times') {
    const other = id === 'stats' ? 'times' : 'stats';
    return present.has(other)
      ? insertBeside(tree, other, id, id === 'stats' ? 'top' : 'bottom')
      : attachAtEdge(tree, id, 'right');
  }
  if (id === 'scramble')
    return present.has('timer') ? insertBeside(tree, 'timer', id, 'top') : attachAtEdge(tree, id, 'top');
  return attachAtEdge(tree, id, 'bottom');
}

/**
 * Turns whatever was stored into a layout for exactly the panels now visible:
 * panels no longer visible are removed (collapsing their splits), newly
 * visible ones are added in a sensible place, and anything that is not a valid
 * tree (including the old rectangle layout) gives the default.
 */
export function normalise(stored: unknown, visible: readonly PanelId[]): Node | null {
  if (!isLayoutTree(stored)) return defaultLayout(visible);
  let tree: Node | null = tidy(stored);
  for (const id of panelIds(tree)) {
    // Spacers stay until removed by hand (if only spacers are left, start over below).
    if (!isSpacer(id) && !visible.includes(id)) tree = tree && removePanel(tree, id);
  }
  if (tree && panelIds(tree).every(isSpacer)) tree = null;
  if (!tree) return defaultLayout(visible);
  for (const id of PANEL_IDS) {
    if (visible.includes(id) && !panelIds(tree).includes(id)) tree = addPanel(tree, id);
  }
  return tree;
}

// ---- spacers ---------------------------------------------------------------------------------

/** A new spacer beside `targetId` (to its right), or along the bottom when no target is given. */
export function addSpacer(tree: Node, targetId?: PanelId): Node {
  const used = panelIds(tree).filter(isSpacer).map((id) => Number(id.slice('spacer-'.length)));
  const id: SpacerId = `spacer-${Math.max(0, ...used) + 1}`;
  return targetId && panelIds(tree).includes(targetId) ? insertBeside(tree, targetId, id, 'right') : attachAtEdge(tree, id, 'bottom');
}

// ---- pointer geometry ------------------------------------------------------------------------

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Which of the five drop zones of a panel a point is in: the outer quarter of each side, else the middle. */
export function zoneAt(box: Box, x: number, y: number): Zone {
  const fx = (x - box.left) / box.width;
  const fy = (y - box.top) / box.height;
  const edges: [Side, number][] = [
    ['left', fx],
    ['right', 1 - fx],
    ['top', fy],
    ['bottom', 1 - fy],
  ];
  const [side, distance] = edges.reduce((a, b) => (b[1] < a[1] ? b : a));
  return distance < 0.25 ? side : 'center';
}

/** The workspace edge a point is within `reach` pixels of, if any (the nearest one at a corner). */
export function edgeAt(box: Box, x: number, y: number, reach: number): Side | null {
  const edges: [Side, number][] = [
    ['left', x - box.left],
    ['right', box.left + box.width - x],
    ['top', y - box.top],
    ['bottom', box.top + box.height - y],
  ];
  const [side, distance] = edges.reduce((a, b) => (b[1] < a[1] ? b : a));
  return distance <= reach ? side : null;
}

/** About the area a dropped panel would take: half of the target on that side, or all of it to swap. */
export function previewBox(box: Box, zone: Zone, share = 0.5): Box {
  const w = box.width * share;
  const h = box.height * share;
  switch (zone) {
    case 'left':
      return { ...box, width: w };
    case 'right':
      return { ...box, left: box.left + box.width - w, width: w };
    case 'top':
      return { ...box, height: h };
    case 'bottom':
      return { ...box, top: box.top + box.height - h, height: h };
    default:
      return box;
  }
}
