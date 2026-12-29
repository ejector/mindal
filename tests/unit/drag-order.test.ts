import { describe, expect, it } from 'vitest';
import { planDrop, type DragItem, type OrderedWorkspace } from '../../src/renderer/drag-order';

const top = (...ids: string[]) => ids.map((id) => ({ id, parent: null }));
const order: OrderedWorkspace[] = [
  { id: 'w1', sessions: top('s1', 's2', 's3') },
  { id: 'w2', sessions: top('s4') },
  { id: 'w3', sessions: [] },
];
const ws = (id: string): DragItem => ({ kind: 'workspace', id });
const se = (id: string): DragItem => ({ kind: 'session', id });

describe('planDrop: workspaces', () => {
  it('moves down: below the last group is the last position', () => {
    expect(planDrop(order, ws('w1'), ws('w3'), true)).toEqual({ to: 3, anchor: ws('w3'), after: true, indicator: ws('w3') });
  });
  it('moves down: above a later group lands before it', () => {
    expect(planDrop(order, ws('w1'), ws('w3'), false)?.to).toBe(2);
  });
  it('moves up', () => {
    expect(planDrop(order, ws('w3'), ws('w1'), false)).toEqual({ to: 1, anchor: ws('w1'), after: false, indicator: ws('w1') });
    expect(planDrop(order, ws('w3'), ws('w1'), true)?.to).toBe(2);
  });
  it('is null on itself and at the same place', () => {
    expect(planDrop(order, ws('w2'), ws('w2'), true)).toBeNull();
    expect(planDrop(order, ws('w2'), ws('w1'), true)).toBeNull(); // right after w1 = where it is
    expect(planDrop(order, ws('w2'), ws('w3'), false)).toBeNull();
  });
  it('is null for an unknown row', () => {
    expect(planDrop(order, ws('w1'), se('nope'), true)).toBeNull();
  });
});

describe('planDrop: sessions', () => {
  it('moves down and up inside the workspace, next to a sibling (no to: session.move takes before/after)', () => {
    expect(planDrop(order, se('s1'), se('s3'), true)).toEqual({ anchor: se('s3'), after: true, indicator: se('s3') });
    expect(planDrop(order, se('s1'), se('s3'), false)).toMatchObject({ anchor: se('s3'), after: false });
    expect(planDrop(order, se('s3'), se('s1'), false)).toMatchObject({ anchor: se('s1'), after: false });
    expect(planDrop(order, se('s3'), se('s1'), true)).toMatchObject({ anchor: se('s1'), after: true });
  });
  it('is null on itself and at the same place', () => {
    expect(planDrop(order, se('s2'), se('s2'), false)).toBeNull();
    expect(planDrop(order, se('s2'), se('s1'), true)).toBeNull();
    expect(planDrop(order, se('s2'), se('s3'), false)).toBeNull();
  });
  it("is null on its own workspace's row or an unknown row", () => {
    expect(planDrop(order, se('s1'), ws('w1'), true)).toBeNull();
    expect(planDrop(order, se('s1'), ws('w1'), false)).toBeNull();
    expect(planDrop(order, se('s1'), ws('nope'), true)).toBeNull();
    expect(planDrop(order, se('s1'), se('nope'), true)).toBeNull();
    expect(planDrop(order, se('nope'), se('s1'), true)).toBeNull();
  });
});

describe('planDrop: session tree', () => {
  // a (b (c), d), e (f), g
  const tree: OrderedWorkspace[] = [
    {
      id: 'w1',
      sessions: [
        { id: 'a', parent: null },
        { id: 'b', parent: 'a' },
        { id: 'c', parent: 'b' },
        { id: 'd', parent: 'a' },
        { id: 'e', parent: null },
        { id: 'f', parent: 'e' },
        { id: 'g', parent: null },
      ],
    },
  ];
  it('moves a top-level session among the top-level sessions', () => {
    expect(planDrop(tree, se('g'), se('a'), false)).toEqual({ anchor: se('a'), after: false, indicator: se('a') });
    expect(planDrop(tree, se('a'), se('g'), true)).toEqual({ anchor: se('g'), after: true, indicator: se('g') });
    expect(planDrop(tree, se('a'), se('e'), true)).toMatchObject({ anchor: se('e'), after: true });
    expect(planDrop(tree, se('a'), se('e'), false)).toBeNull(); // right before e = where it is
  });
  it('moves a child among its parent\'s children', () => {
    expect(planDrop(tree, se('d'), se('b'), false)).toEqual({ anchor: se('b'), after: false, indicator: se('b') });
    expect(planDrop(tree, se('b'), se('d'), true)).toMatchObject({ anchor: se('d'), after: true });
    expect(planDrop(tree, se('b'), se('d'), false)).toBeNull();
  });
  it('is null on a session that is not a sibling', () => {
    expect(planDrop(tree, se('b'), se('a'), false)).toBeNull(); // its parent
    expect(planDrop(tree, se('b'), se('c'), true)).toBeNull(); // its child
    expect(planDrop(tree, se('b'), se('f'), true)).toBeNull(); // another parent's child
    expect(planDrop(tree, se('a'), se('b'), true)).toBeNull(); // a top-level session over a child
    expect(planDrop(tree, se('c'), se('d'), true)).toBeNull(); // its parent's sibling
  });
  it('puts the line after a sibling\'s block under its last visible row', () => {
    // g after a: the line under d, a's last row.
    expect(planDrop(tree, se('g'), se('a'), true)).toEqual({ anchor: se('a'), after: true, indicator: se('d') });
    // b after d (a leaf): under d itself.
    expect(planDrop(tree, se('b'), se('d'), true)?.indicator).toEqual(se('d'));
    // Before a block: on the sibling's own row.
    expect(planDrop(tree, se('g'), se('e'), false)?.indicator).toEqual(se('e'));
    // A folded e hides f: the line goes under e.
    const folded: OrderedWorkspace[] = [
      { id: 'w1', sessions: tree[0]!.sessions.map((s) => (s.id === 'f' ? { ...s, hidden: true } : s)) },
    ];
    expect(planDrop(folded, se('a'), se('e'), true)).toEqual({ anchor: se('e'), after: true, indicator: se('e') });
  });
  it('takes the lower half of a sibling block\'s last visible row as after that sibling', () => {
    // g over d's lower half (the last row of a's block): after a.
    expect(planDrop(tree, se('g'), se('d'), true)).toEqual({ anchor: se('a'), after: true, indicator: se('d') });
    // a over f's lower half (the last row of e's block): after e.
    expect(planDrop(tree, se('a'), se('f'), true)).toEqual({ anchor: se('e'), after: true, indicator: se('f') });
    // d over c's lower half: c ends b's block, so after b, where d already is.
    expect(planDrop(tree, se('d'), se('c'), true)).toBeNull();
    // Any other row inside a sibling's block is no target.
    expect(planDrop(tree, se('g'), se('d'), false)).toBeNull(); // d's upper half
    expect(planDrop(tree, se('g'), se('b'), true)).toBeNull(); // not the block's last row
    expect(planDrop(tree, se('g'), se('c'), true)).toBeNull();
    // Its own descendants stay no target.
    expect(planDrop(tree, se('a'), se('d'), true)).toBeNull();
    expect(planDrop(tree, se('a'), se('c'), true)).toBeNull();
  });
});

describe('planDrop: a session over another workspace', () => {
  // w1: a (b), c. w2: d (e (f)), g. w3: empty.
  const across = (hidden: string[] = []): OrderedWorkspace[] => {
    const row = (id: string, parent: string | null) => ({ id, parent, hidden: hidden.includes(id) });
    return [
      { id: 'w1', sessions: [row('a', null), row('b', 'a'), row('c', null)] },
      { id: 'w2', sessions: [row('d', null), row('e', 'd'), row('f', 'e'), row('g', null)] },
      { id: 'w3', sessions: [] },
    ];
  };
  const plan = (dragged: string, hovered: DragItem, lowerHalf: boolean, hidden: string[] = []) =>
    planDrop(across(hidden), se(dragged), hovered, lowerHalf);

  it("goes last on the workspace's own row, either half, also of an empty workspace", () => {
    for (const lowerHalf of [false, true]) {
      for (const id of ['w2', 'w3']) {
        expect(plan('a', ws(id), lowerHalf)).toEqual({ workspace: id, into: true, anchor: ws(id), after: false, indicator: ws(id) });
      }
    }
    expect(plan('g', ws('w1'), true)).toMatchObject({ workspace: 'w1', into: true });
  });
  it("goes before or after a top-level session, by the row's half", () => {
    expect(plan('a', se('g'), false)).toEqual({ workspace: 'w2', anchor: se('g'), after: false, indicator: se('g') });
    expect(plan('a', se('g'), true)).toEqual({ workspace: 'w2', anchor: se('g'), after: true, indicator: se('g') });
    expect(plan('a', se('d'), false)).toEqual({ workspace: 'w2', anchor: se('d'), after: false, indicator: se('d') });
    // To an earlier workspace as well.
    expect(plan('g', se('c'), false)).toEqual({ workspace: 'w1', anchor: se('c'), after: false, indicator: se('c') });
  });
  it("after a block draws the line under its last visible row, whose lower half is a target too", () => {
    const afterD = { workspace: 'w2', anchor: se('d'), after: true, indicator: se('f') };
    expect(plan('a', se('d'), true)).toEqual(afterD);
    expect(plan('a', se('f'), true)).toEqual(afterD);
    // Folded blocks: e hides f, then d hides both.
    expect(plan('a', se('e'), true, ['f'])).toEqual({ ...afterD, indicator: se('e') });
    expect(plan('a', se('d'), true, ['f'])).toEqual({ ...afterD, indicator: se('e') });
    expect(plan('a', se('d'), true, ['e', 'f'])).toEqual({ ...afterD, indicator: se('d') });
  });
  it('is null on any other child row there', () => {
    expect(plan('a', se('e'), true)).toBeNull(); // not the block's last row
    expect(plan('a', se('e'), false)).toBeNull();
    expect(plan('a', se('f'), false)).toBeNull();
    expect(plan('a', se('e'), false, ['f'])).toBeNull();
  });
  it('a child lands among the top-level sessions there too', () => {
    expect(plan('b', se('g'), false)).toEqual({ workspace: 'w2', anchor: se('g'), after: false, indicator: se('g') });
    expect(plan('f', se('a'), true)).toEqual({ workspace: 'w1', anchor: se('a'), after: true, indicator: se('b') });
    expect(plan('e', ws('w3'), true)).toMatchObject({ workspace: 'w3', into: true });
    expect(plan('b', ws('w1'), true)).toBeNull(); // its own workspace's row
  });
  it('drops inside its own workspace name no workspace', () => {
    expect(plan('a', se('c'), true)).toEqual({ anchor: se('c'), after: true, indicator: se('c') });
    expect(plan('c', se('b'), true)).toBeNull(); // after a = where it is
    expect(plan('c', se('a'), false)).toEqual({ anchor: se('a'), after: false, indicator: se('a') });
  });
});
