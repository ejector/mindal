// The terminal area's pane layout (`split-layout.ts`): panes for a selection, next/previous pane,
// the selection after a pane closes, the widths a divider drag gives, the sidebar's split numbers,
// and Split With's candidates and which session joins which split.
import { describe, expect, it } from 'vitest';
import type { Split } from '../../src/core/types';
import {
  dragSizes,
  joinCandidates,
  menuJoin,
  MIN_PANE_WIDTH,
  normalized,
  paneAfterClose,
  panesFor,
  splitNumbers,
  splitOf,
  stepPane,
} from '../../src/renderer/split-layout';

const splits: Split[] = [
  { id: 'sp_1', sessions: ['s_1', 's_2'], sizes: [0.5, 0.5] },
  { id: 'sp_2', sessions: ['s_3', 's_4', 's_5'], sizes: [2, 1, 1] },
];

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

describe('splitOf / panesFor', () => {
  it('finds the split a session is a pane of', () => {
    expect(splitOf(splits, 's_4')?.id).toBe('sp_2');
    expect(splitOf(splits, 's_9')).toBeUndefined();
  });

  it('shows the selected session’s split left to right, sizes summing to 1', () => {
    expect(panesFor(splits, 's_4')).toEqual({
      split: 'sp_2',
      panes: [
        { session: 's_3', size: 0.5 },
        { session: 's_4', size: 0.25 },
        { session: 's_5', size: 0.25 },
      ],
    });
  });

  it('shows a session in no split alone, and nothing without a selection', () => {
    expect(panesFor(splits, 's_9')).toEqual({ split: null, panes: [{ session: 's_9', size: 1 }] });
    expect(panesFor(splits, null)).toEqual({ split: null, panes: [] });
  });

  it('leaves out unknown panes; fewer than 2 known (or the selected one unknown) shows the session alone', () => {
    expect(panesFor(splits, 's_3', (id) => id !== 's_4')).toEqual({
      split: 'sp_2',
      panes: [
        { session: 's_3', size: 2 / 3 },
        { session: 's_5', size: 1 / 3 },
      ],
    });
    expect(panesFor(splits, 's_1', (id) => id === 's_1')).toEqual({ split: null, panes: [{ session: 's_1', size: 1 }] });
    expect(panesFor(splits, 's_3', (id) => id !== 's_3')).toEqual({ split: null, panes: [{ session: 's_3', size: 1 }] });
  });

  it('makes bad sizes equal', () => {
    const bad: Split[] = [{ id: 'sp_1', sessions: ['s_1', 's_2', 's_3'], sizes: [1, 0] }];
    expect(panesFor(bad, 's_1').panes.map((p) => p.size)).toEqual([1 / 3, 1 / 3, 1 / 3]);
    expect(normalized([1, Number.NaN])).toEqual([0.5, 0.5]);
    expect(normalized([1, 3])).toEqual([0.25, 0.75]);
    expect(normalized([1e308, 1e308])).toEqual([0.5, 0.5]);
  });
});

describe('stepPane', () => {
  const panes = ['s_1', 's_2', 's_3'];

  it('moves to the next and previous pane, wrapping around', () => {
    expect(stepPane(panes, 's_1', 1)).toBe('s_2');
    expect(stepPane(panes, 's_3', 1)).toBe('s_1');
    expect(stepPane(panes, 's_1', -1)).toBe('s_3');
    expect(stepPane(panes, 's_2', -1)).toBe('s_1');
  });

  it('does nothing without a split or for a session that is not a pane', () => {
    expect(stepPane(['s_1'], 's_1', 1)).toBeNull();
    expect(stepPane([], null, 1)).toBeNull();
    expect(stepPane(panes, null, 1)).toBeNull();
    expect(stepPane(panes, 's_9', -1)).toBeNull();
  });
});

describe('paneAfterClose', () => {
  it('gives the right neighbour, else the left one', () => {
    expect(paneAfterClose(['s_1', 's_2', 's_3'], 's_2')).toBe('s_3');
    expect(paneAfterClose(['s_1', 's_2', 's_3'], 's_3')).toBe('s_2');
    expect(paneAfterClose(['s_1', 's_2'], 's_1')).toBe('s_2');
  });

  it('skips panes already gone; null when none is left or the session is not a pane', () => {
    const known = (id: string): boolean => id !== 's_3';
    expect(paneAfterClose(['s_1', 's_2', 's_3'], 's_2', known)).toBe('s_1');
    expect(paneAfterClose(['s_1', 's_2'], 's_1', () => false)).toBeNull();
    expect(paneAfterClose(['s_1', 's_2'], 's_9')).toBeNull();
  });
});

describe('dragSizes', () => {
  it('moves only the two panes beside the divider, in CSS px of the shared width', () => {
    const sizes = dragSizes([0.5, 0.25, 0.25], 0, -100, 1000);
    expect(sizes[0]).toBeCloseTo(0.4);
    expect(sizes[1]).toBeCloseTo(0.35);
    expect(sizes[2]).toBeCloseTo(0.25);
    expect(sum(sizes)).toBeCloseTo(1);
    const right = dragSizes([0.5, 0.25, 0.25], 1, 50, 1000);
    expect(right.map((x) => Number(x.toFixed(6)))).toEqual([0.5, 0.3, 0.2]);
  });

  it('keeps each of the two panes at least the minimum width', () => {
    // Close, not equal: the sizes are normalised by the Model's rule (scaled by the largest first).
    expect(dragSizes([0.5, 0.5], 0, -10_000, 1000)).toEqual([expect.closeTo(MIN_PANE_WIDTH / 1000), expect.closeTo(1 - MIN_PANE_WIDTH / 1000)]);
    expect(dragSizes([0.5, 0.5], 0, 10_000, 1000)).toEqual([expect.closeTo(1 - MIN_PANE_WIDTH / 1000), expect.closeTo(MIN_PANE_WIDTH / 1000)]);
  });

  it('caps the minimum at half the width divided by the pane count, so many panes still drag', () => {
    // 30 panes in 1500 px: 50 px each, below the 100 px minimum; the cap (25 px) lets them move.
    const start = Array.from({ length: 30 }, () => 1 / 30);
    const sizes = dragSizes(start, 4, 20, 1500);
    expect(sizes[4]! * 1500).toBeCloseTo(70);
    expect(sizes[5]! * 1500).toBeCloseTo(30);
    expect(sizes[6]! * 1500).toBeCloseTo(50);
    expect(sum(sizes)).toBeCloseTo(1);
    // Not below the cap.
    expect(dragSizes(start, 4, -40, 1500)[4]! * 1500).toBeCloseTo(25);
    expect(dragSizes(start, 4, 40, 1500)[5]! * 1500).toBeCloseTo(25);
  });

  it('does not push a pane that starts below the minimum up to it: it only cannot get narrower', () => {
    // 50 px on the right, below the 100 px minimum: a press with no movement changes nothing.
    const still = dragSizes([0.95, 0.05], 0, 0, 1000);
    expect(still[0]).toBeCloseTo(0.95);
    expect(still[1]).toBeCloseTo(0.05);
    // Dragging towards it stops at its start width; away from it widens it by the movement.
    const towards = dragSizes([0.95, 0.05], 0, 30, 1000);
    expect(towards[1]! * 1000).toBeCloseTo(50);
    const away = dragSizes([0.95, 0.05], 0, -10, 1000);
    expect(away[0]! * 1000).toBeCloseTo(940);
    expect(away[1]! * 1000).toBeCloseTo(60);
    // The pane on the other side still keeps the minimum.
    expect(dragSizes([0.95, 0.05], 0, -10_000, 1000)[0]! * 1000).toBeCloseTo(MIN_PANE_WIDTH);
    // Both panes below the minimum: nothing moves.
    const both = dragSizes([0.04, 0.04, 0.92], 0, 20, 1000, 100);
    expect(both[0]! * 1000).toBeCloseTo(40);
    expect(both[1]! * 1000).toBeCloseTo(40);
  });

  it('works from the sizes at the press, so the drag is the pointer’s total movement', () => {
    const start = [0.5, 0.5];
    const a = dragSizes(start, 0, 30, 600);
    const b = dragSizes(start, 0, 60, 600);
    expect(a[0]! * 600).toBeCloseTo(330);
    expect(b[0]! * 600).toBeCloseTo(360);
  });

  it('changes nothing for a bad divider, width or movement', () => {
    expect(dragSizes([0.5, 0.5], 1, 10, 1000)).toEqual([0.5, 0.5]);
    expect(dragSizes([0.5, 0.5], -1, 10, 1000)).toEqual([0.5, 0.5]);
    expect(dragSizes([0.5, 0.5], 0, 10, 0)).toEqual([0.5, 0.5]);
    expect(dragSizes([0.5, 0.5], 0, Number.NaN, 1000)).toEqual([0.5, 0.5]);
    expect(dragSizes([1, 1], 0, 0, 1000)).toEqual([0.5, 0.5]);
  });
});

describe('splitNumbers', () => {
  it("numbers each split's sessions by the split's place in the workspace", () => {
    expect(splitNumbers(splits)).toEqual(
      new Map([
        ['s_1', 1],
        ['s_2', 1],
        ['s_3', 2],
        ['s_4', 2],
        ['s_5', 2],
      ]),
    );
  });

  it('gives nothing without splits, and a session named twice keeps its first split', () => {
    expect(splitNumbers([]).size).toBe(0);
    const twice: Split[] = [splits[0]!, { id: 'sp_3', sessions: ['s_2', 's_6'], sizes: [0.5, 0.5] }];
    expect(splitNumbers(twice).get('s_2')).toBe(1);
    expect(splitNumbers(twice).get('s_6')).toBe(2);
  });
});

describe('joinCandidates', () => {
  const sessions = ['s_1', 's_2', 's_3', 's_4', 's_5', 's_9'].map((id) => ({ id, name: `n${id.slice(2)}`, extra: true }));

  it("lists the workspace's other sessions in sidebar order, without the members of the session's split", () => {
    expect(joinCandidates(sessions, splits, 's_4')).toEqual([
      { id: 's_1', name: 'n1' },
      { id: 's_2', name: 'n2' },
      { id: 's_9', name: 'n9' },
    ]);
  });

  it('for a session in no split, every other session, also those in splits', () => {
    expect(joinCandidates(sessions, splits, 's_9').map((c) => c.id)).toEqual(['s_1', 's_2', 's_3', 's_4', 's_5']);
  });

  it('nothing when the session is alone in its workspace or its split holds all of them', () => {
    expect(joinCandidates([{ id: 's_9', name: 'n9' }], splits, 's_9')).toEqual([]);
    expect(joinCandidates(sessions.slice(0, 2), splits, 's_1')).toEqual([]);
  });
});

describe('menuJoin', () => {
  it('the picked session joins the row session’s split, or a new split of the two', () => {
    expect(menuJoin(splits, 's_1', 's_9')).toEqual({ session: 's_9', splitOf: 's_1' });
    expect(menuJoin(splits, 's_9', 's_8')).toEqual({ session: 's_8', splitOf: 's_9' });
  });

  it('with both in splits, the picked session leaves its split for the row session’s', () => {
    expect(menuJoin(splits, 's_1', 's_4')).toEqual({ session: 's_4', splitOf: 's_1' });
  });

  it('a row session in no split joins the picked session’s split, so that split stays whole', () => {
    expect(menuJoin(splits, 's_9', 's_4')).toEqual({ session: 's_9', splitOf: 's_4' });
  });
});
