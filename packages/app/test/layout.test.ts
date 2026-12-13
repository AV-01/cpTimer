import { describe, expect, it } from 'vitest';
import {
  CARD_IDS,
  MVP_PANEL_IDS,
  defaultLayout,
  hasLeftRail,
  dividerToward,
  dockAtEdge,
  dockPanel,
  edgeAt,
  equaliseSplit,
  isLayoutTree,
  movePanel,
  neighbour,
  normalise,
  panelIds,
  pathTo,
  previewBox,
  removePanel,
  resizeDivider,
  zoneAt,
  type Node,
  type PanelId,
} from '../src/layout/model.js';
import { DEFAULT_SETTINGS, withDefaults } from '../src/data/settings.js';
import { parseBackup, toBackup } from '../src/data/backup.js';

const subsets = (ids: readonly PanelId[]): PanelId[][] =>
  Array.from({ length: 2 ** ids.length }, (_, mask) => ids.filter((_, i) => mask & (1 << i)));

/** The invariants every operation must keep. */
function expectTidy(node: Node, parentDir?: string) {
  if (node.kind === 'panel') return;
  expect(node.children.length).toBeGreaterThanOrEqual(2);
  expect(node.sizes).toHaveLength(node.children.length);
  expect(node.sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
  node.sizes.forEach((s) => expect(s).toBeGreaterThan(0));
  expect(node.dir).not.toBe(parentDir);
  node.children.forEach((c) => expectTidy(c, node.dir));
}

const all = MVP_PANEL_IDS;
const def = (ids: readonly PanelId[] = all) => defaultLayout(ids)!;
const sorted = (node: Node) => [...panelIds(node)].sort();

const panel = (id: PanelId): Node => ({ kind: 'panel', id });
const row = (children: Node[], sizes: number[]): Node => ({ kind: 'split', dir: 'row', children, sizes });
const col = (children: Node[], sizes: number[]): Node => ({ kind: 'split', dir: 'col', children, sizes });

describe('defaultLayout', () => {
  it('is tidy and holds exactly the visible panels, for every combination', () => {
    for (const visible of subsets(MVP_PANEL_IDS)) {
      const layout = defaultLayout(visible);
      if (visible.length === 0) {
        expect(layout).toBeNull();
        continue;
      }
      expect(sorted(layout!), visible.join()).toEqual([...visible].sort());
      expectTidy(layout!);
    }
  });

  it('prioritises stats, solve history, scramble and timer, with the camera to the right of the timer', () => {
    const root = def();
    expect(root).toMatchObject({ kind: 'split', dir: 'row' });
    if (root.kind !== 'split') return;
    expect(root.sizes[0]).toBeCloseTo(0.22);
    const [left, right] = root.children as [Node, Node];
    expect(left).toMatchObject({ kind: 'split', dir: 'col' });
    expect(right).toMatchObject({ kind: 'split', dir: 'col' });
    if (left.kind !== 'split' || right!.kind !== 'split') return;
    expect(panelIds(left)).toEqual(['stats', 'times']);
    expect(right.children.map((c) => (c.kind === 'panel' ? c.id : c.dir))).toEqual(['scramble', 'row']);
    expect(right.sizes[0]!).toBeLessThan(right.sizes[1]!);
    expect(panelIds(right.children[1]!)).toEqual(['timer', 'camera']);
    expect(right.children[1]).toMatchObject({ sizes: [0.68, 0.32] });
  });

  it('starts with a left sidebar, so the top bar can line up with it', () => {
    expect(hasLeftRail(def())).toBe(true);
    expect(hasLeftRail(def(['timer', 'scramble']))).toBe(false);
    expect(hasLeftRail(row([panel('timer'), panel('stats')], [0.7, 0.3]))).toBe(false);
    expect(hasLeftRail(col([panel('stats'), panel('timer')], [0.3, 0.7]))).toBe(false);
    expect(hasLeftRail(null)).toBe(false);
  });

  it('gives the timer the freed room when there are no cards, and a single panel is just a panel', () => {
    expect(def(['timer', 'scramble', 'stats', 'times']).kind).toBe('split');
    expect(def(['timer'])).toEqual(panel('timer'));
  });
});

describe('removePanel', () => {
  it('collapses a split down to its last child and hands the space to a neighbour', () => {
    const tree = row([panel('timer'), col([panel('stats'), panel('times')], [0.5, 0.5])], [0.7, 0.3]);
    const rest = removePanel(tree, 'stats')!;
    expect(rest).toEqual(row([panel('timer'), panel('times')], [0.7, 0.3]));
    expect(removePanel(panel('timer'), 'timer')).toBeNull();
    const three = row([panel('timer'), panel('stats'), panel('times')], [0.5, 0.3, 0.2]);
    expect((removePanel(three, 'stats') as { sizes: number[] }).sizes[0]).toBeCloseTo(0.8);
  });
});

describe('dockPanel', () => {
  it('is a no-op onto itself, or for unknown panels', () => {
    const tree = def();
    expect(dockPanel(tree, 'timer', 'timer', 'left')).toBe(tree);
    expect(dockPanel(tree, 'timer', 'timer', 'center')).toBe(tree);
    expect(dockPanel(panel('timer'), 'stats', 'timer', 'left')).toEqual(panel('timer'));
  });

  it('docks onto a side, taking half of the target', () => {
    const tree = row([panel('timer'), panel('stats')], [0.7, 0.3]);
    const next = dockPanel(col([panel('scramble'), tree], [0.2, 0.8]), 'scramble', 'timer', 'left');
    expectTidy(next);
    // scramble and timer now share one row inside the same row as stats: merged into a three-way split
    expect(next).toMatchObject({ kind: 'split', dir: 'row' });
    expect(panelIds(next)).toEqual(['scramble', 'timer', 'stats']);
  });

  it('wraps a target in a new split when the direction differs, new panel on the chosen side with half', () => {
    const tree = row([panel('timer'), panel('stats')], [0.7, 0.3]);
    const next = dockPanel(tree, 'stats', 'timer', 'bottom');
    expectTidy(next);
    expect(next).toEqual(col([panel('timer'), panel('stats')], [0.5, 0.5]));
    const top = dockPanel(tree, 'stats', 'timer', 'top');
    expect(top).toEqual(col([panel('stats'), panel('timer')], [0.5, 0.5]));
  });

  it('joins an existing split of the same direction with an equal share', () => {
    const tree = row([panel('timer'), panel('stats'), panel('times')], [0.5, 0.25, 0.25]);
    const next = dockPanel(tree, 'times', 'timer', 'left');
    expect(panelIds(next)).toEqual(['times', 'timer', 'stats']);
    expectTidy(next);
    expect((next as { sizes: number[] }).sizes[0]).toBeCloseTo(1 / 3);
  });

  it('docks next to a sibling inside the same split', () => {
    const tree = row([panel('timer'), panel('stats'), panel('times')], [0.5, 0.25, 0.25]);
    const next = dockPanel(tree, 'timer', 'stats', 'right');
    expect(panelIds(next)).toEqual(['stats', 'timer', 'times']);
    expectTidy(next);
  });

  it('moving the last panel out of a split collapses it', () => {
    const tree = row([panel('timer'), col([panel('stats'), panel('times')], [0.5, 0.5])], [0.7, 0.3]);
    const next = dockPanel(tree, 'stats', 'timer', 'top');
    expectTidy(next);
    expect(sorted(next)).toEqual(['stats', 'timer', 'times']);
    // times is now alone in the right column, which is just a panel in the row
    expect(next).toMatchObject({ kind: 'split', dir: 'row' });
    expect((next as { children: Node[] }).children[1]).toEqual(panel('times'));
  });

  it('centre swaps two panels of different sizes, keeping the sizes', () => {
    const tree = def();
    const next = dockPanel(tree, 'timer', 'stats', 'center');
    expectTidy(next);
    expect(sorted(next)).toEqual(sorted(tree));
    expect(pathTo(next, 'stats')).toEqual(pathTo(tree, 'timer'));
    expect(pathTo(next, 'timer')).toEqual(pathTo(tree, 'stats'));
    expect(dockPanel(next, 'timer', 'stats', 'center')).toEqual(tree);
  });

  it('keeps the tree valid for every drag, target and zone', () => {
    const tree = def();
    for (const drag of all) {
      for (const target of all) {
        for (const zone of ['left', 'right', 'top', 'bottom', 'center'] as const) {
          const next = dockPanel(tree, drag, target, zone);
          expectTidy(next);
          expect(sorted(next)).toEqual(sorted(tree));
        }
      }
    }
  });

  it('works on a tree with a single panel', () => {
    expect(dockPanel(panel('timer'), 'timer', 'timer', 'left')).toEqual(panel('timer'));
    expect(dockAtEdge(panel('timer'), 'timer', 'left')).toEqual(panel('timer'));
  });
});

describe('dockAtEdge', () => {
  it('docks as a full-height column on the far left, in one drag each', () => {
    let tree = def();
    tree = dockAtEdge(tree, 'stats', 'left');
    tree = dockAtEdge(tree, 'times', 'left');
    expectTidy(tree);
    expect(tree).toMatchObject({ kind: 'split', dir: 'row' });
    expect((tree as { children: Node[] }).children.slice(0, 2)).toEqual([panel('times'), panel('stats')]);
    expect(sorted(tree)).toEqual([...all].sort());
  });

  it('adds a row across the top or bottom', () => {
    const tree = dockAtEdge(def(), 'camera', 'bottom');
    expectTidy(tree);
    expect(tree).toMatchObject({ kind: 'split', dir: 'col' });
    expect((tree as { children: Node[] }).children.at(-1)).toEqual(panel('camera'));
  });

  it('joins a root split of the same direction instead of nesting', () => {
    const tree = dockAtEdge(row([panel('timer'), panel('stats'), panel('times')], [0.5, 0.25, 0.25]), 'timer', 'right');
    expect((tree as { children: Node[] }).children).toHaveLength(3);
    expect(panelIds(tree)).toEqual(['stats', 'times', 'timer']);
    expectTidy(tree);
  });
});

describe('resizeDivider', () => {
  const tree = row([panel('timer'), panel('stats')], [0.7, 0.3]);

  it('moves the divider and keeps the total', () => {
    const next = resizeDivider(tree, [], 0, 0.05) as { sizes: number[] };
    expect(next.sizes[0]).toBeCloseTo(0.75);
    expect(next.sizes[1]).toBeCloseTo(0.25);
  });

  it('stops at the minimum sizes', () => {
    const left = resizeDivider(tree, [], 0, -1) as { sizes: number[] };
    expect(left.sizes[0]).toBeCloseTo(8 / 24);
    const right = resizeDivider(tree, [], 0, 1) as { sizes: number[] };
    expect(right.sizes[1]).toBeCloseTo(5 / 24);
  });

  it('never pulls a side that is already under its minimum', () => {
    const squeezed = row([panel('timer'), panel('stats')], [0.9, 0.1]);
    const grow = resizeDivider(squeezed, [], 0, 0.05) as { sizes: number[] };
    expect(grow.sizes[0]).toBeCloseTo(0.9);
    const shrink = resizeDivider(squeezed, [], 0, -0.1) as { sizes: number[] };
    expect(shrink.sizes[0]).toBeCloseTo(0.8);
  });

  it('works on a nested split, using the nested container for the minimums', () => {
    const nested = row([panel('scramble'), col([panel('timer'), panel('stats')], [0.5, 0.5])], [0.6, 0.4]);
    const deep = resizeDivider(nested, [1], 0, 1) as { children: Node[] };
    const inner = deep.children[1] as { sizes: number[] };
    expect(inner.sizes[1]).toBeCloseTo(2 / (12 * 1)); // stats needs 2 of 12 rows
  });

  it('ignores a bad path or index, and equalises on request', () => {
    expect(resizeDivider(tree, [3], 0, 0.1)).toBe(tree);
    expect(resizeDivider(tree, [], 5, 0.1)).toBe(tree);
    expect((equaliseSplit(tree, []) as { sizes: number[] }).sizes).toEqual([0.5, 0.5]);
  });
});

describe('normalise', () => {
  it('uses the default for nothing, garbage and the old rectangle layout', () => {
    for (const bad of [null, undefined, {}, 'x', 5, { timer: { x: 0, y: 0, w: 10, h: 5 } }, { kind: 'split' }]) {
      expect(normalise(bad, all)).toEqual(def());
    }
    expect(normalise(row([panel('timer'), panel('timer')], [0.5, 0.5]), all)).toEqual(def());
    expect(normalise({ kind: 'panel', id: 'nope' }, all)).toEqual(def());
  });

  it('leaves a valid, complete layout alone', () => {
    const custom = dockAtEdge(def(), 'stats', 'left');
    expect(normalise(custom, all)).toEqual(custom);
    expect(isLayoutTree(custom)).toBe(true);
  });

  it('removes panels that are no longer visible, collapsing splits', () => {
    const visible = ['timer', 'scramble', 'stats', 'times'] as PanelId[];
    const next = normalise(def(), visible)!;
    expectTidy(next);
    expect(sorted(next)).toEqual([...visible].sort());
  });

  it('brings the local camera panel back beside the timer while retaining stats and times', () => {
    const base = def(['timer', 'scramble', 'stats', 'times']);
    const withCamera = normalise(base, ['timer', 'scramble', 'stats', 'times', 'camera'])!;
    expectTidy(withCamera);
    const timer = pathTo(withCamera, 'timer')!;
    const camera = pathTo(withCamera, 'camera')!;
    expect(camera.slice(0, -1)).toEqual(timer.slice(0, -1));

    const noStats = normalise(def(['timer', 'times']), ['timer', 'stats', 'times'])!;
    expectTidy(noStats);
    expect(pathTo(noStats, 'stats')!.length).toBe(pathTo(noStats, 'times')!.length);
    expect(sorted(noStats)).toEqual(['stats', 'timer', 'times']);
  });

  it('is tidy for every visible set, whatever was stored', () => {
    const custom = dockAtEdge(dockPanel(def(), 'camera', 'timer', 'left'), 'times', 'top');
    for (const visible of subsets(MVP_PANEL_IDS)) {
      if (!visible.length) continue;
      const next = normalise(custom, visible)!;
      expectTidy(next);
      expect(sorted(next), visible.join()).toEqual([...visible].sort());
    }
  });

  it('falls back to the default when nothing stored is visible', () => {
    expect(normalise(panel('camera'), ['timer'])).toEqual(panel('timer'));
  });

  it('merges same-direction nesting in a stored tree', () => {
    const messy = row([row([panel('timer'), panel('stats')], [0.5, 0.5]), panel('times')], [0.5, 0.5]);
    const next = normalise(messy, ['timer', 'stats', 'times'])!;
    expectTidy(next);
    expect((next as { children: Node[] }).children).toHaveLength(3);
  });
});

describe('removing and re-adding panels', () => {
  const without = (ids: PanelId[]) => all.filter((id) => !ids.includes(id));

  it('hiding a panel and showing it again keeps the tree valid and complete', () => {
    const custom = dockAtEdge(def(), 'stats', 'left');
    for (const id of all) {
      const shown = normalise(custom, without([id]))!;
      expectTidy(shown);
      expect(sorted(shown)).toEqual(without([id]).sort());
      const back = normalise(shown, all)!;
      expectTidy(back);
      expect(sorted(back)).toEqual([...all].sort());
    }
  });

  it('leaves just the timer when everything else is removed', () => {
    expect(normalise(def(), ['timer'])).toEqual(panel('timer'));
    const back = normalise(panel('timer'), all)!;
    expectTidy(back);
    expect(sorted(back)).toEqual([...all].sort());
  });

  it('a removed panel hands its space to its neighbour, and a stored layout puts it back where it was', () => {
    const tree = def();
    const hidden = removePanel(tree, 'histogram')!;
    expectTidy(hidden);
    expect(normalise(tree, without(['histogram']))).toEqual(hidden);
    expect(normalise(tree, all)).toEqual(tree);
  });

  it('removing every panel but the timer one by one stays valid', () => {
    let tree: Node | null = def();
    for (const id of all.filter((p) => p !== 'timer')) {
      tree = removePanel(tree!, id);
      expectTidy(tree!);
    }
    expect(tree).toEqual(panel('timer'));
  });
});

describe('keyboard helpers', () => {
  const tree = def();

  it('finds the neighbour across the nearest divider', () => {
    expect(neighbour(tree, 'timer', 'left')).toBe('times');
    expect(neighbour(tree, 'timer', 'top')).toBe('scramble');
    expect(neighbour(tree, 'timer', 'right')).toBe('camera');
    expect(neighbour(tree, 'stats', 'bottom')).toBe('times');
    expect(neighbour(tree, 'times', 'right')).toBe('timer');
  });

  it('docks beside the neighbour, or onto the workspace edge when there is none', () => {
    const swapped = movePanel(tree, 'timer', 'top');
    expect(panelIds(swapped).indexOf('timer')).toBeLessThan(panelIds(swapped).indexOf('scramble'));
    const besideCamera = movePanel(tree, 'timer', 'right');
    expect(panelIds(besideCamera).indexOf('camera')).toBeLessThan(panelIds(besideCamera).indexOf('timer'));
    const toEdge = movePanel(besideCamera, 'timer', 'right');
    expectTidy(toEdge);
    expect(toEdge).toMatchObject({ kind: 'split', dir: 'row' });
    expect((toEdge as { children: Node[] }).children.at(-1)).toEqual(panel('timer'));
    expect(movePanel(toEdge, 'timer', 'right')).toBe(toEdge);
  });

  it('finds the divider on a side of a panel', () => {
    expect(dividerToward(tree, 'timer', 'left')).toEqual({ path: [], index: 0 });
    expect(dividerToward(tree, 'timer', 'right')).toEqual({ path: [1, 1], index: 0 });
    expect(dividerToward(tree, 'timer', 'bottom')).toBeNull();
  });
});

describe('pointer geometry', () => {
  const box = { left: 100, top: 50, width: 400, height: 200 };

  it('picks one of five zones', () => {
    expect(zoneAt(box, 110, 150)).toBe('left');
    expect(zoneAt(box, 490, 150)).toBe('right');
    expect(zoneAt(box, 300, 55)).toBe('top');
    expect(zoneAt(box, 300, 245)).toBe('bottom');
    expect(zoneAt(box, 300, 150)).toBe('center');
  });

  it('finds the nearest workspace edge within reach', () => {
    expect(edgeAt(box, 105, 150, 20)).toBe('left');
    expect(edgeAt(box, 300, 245, 20)).toBe('bottom');
    expect(edgeAt(box, 300, 150, 20)).toBeNull();
  });

  it('previews half of a side, or all of the target to swap', () => {
    expect(previewBox(box, 'left')).toEqual({ left: 100, top: 50, width: 200, height: 200 });
    expect(previewBox(box, 'bottom')).toEqual({ left: 100, top: 150, width: 400, height: 100 });
    expect(previewBox(box, 'center')).toEqual(box);
  });
});

describe('layout in settings', () => {
  it('defaults to null, and old stored settings without a layout still load', () => {
    expect(DEFAULT_SETTINGS.layout).toBeNull();
    expect(withDefaults({ decimals: 3 }).layout).toBeNull();
  });

  it('survives a backup export and import', () => {
    const layout = dockAtEdge(def(), 'stats', 'left');
    const restored = parseBackup(JSON.stringify(toBackup([], withDefaults({ layout }), 0)));
    expect(withDefaults(restored.settings).layout).toEqual(layout);
  });

  it('an old rectangle layout in settings is ignored, not a crash', () => {
    const old = withDefaults({ layout: { timer: { x: 0, y: 0, w: 17, h: 6 } } as never });
    expect(normalise(old.layout, all)).toEqual(def());
  });
});
