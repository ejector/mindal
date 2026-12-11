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
    expect(planDrop(order, ws('w1'), ws('w3'), true)).toEqual({ to: 3, anchor: ws('w3'), after: true });
  });
  it('moves down: above a later group lands before it', () => {
    expect(planDrop(order, ws('w1'), ws('w3'), false)?.to).toBe(2);
  });
  it('moves up', () => {
    expect(planDrop(order, ws('w3'), ws('w1'), false)).toEqual({ to: 1, anchor: ws('w1'), after: false });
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
  it('moves down and up inside the workspace', () => {
    expect(planDrop(order, se('s1'), se('s3'), true)).toEqual({ to: 3, anchor: se('s3'), after: true });
    expect(planDrop(order, se('s1'), se('s3'), false)?.to).toBe(2);
    expect(planDrop(order, se('s3'), se('s1'), false)?.to).toBe(1);
    expect(planDrop(order, se('s3'), se('s1'), true)?.to).toBe(2);
  });
  it('is null on itself and at the same place', () => {
    expect(planDrop(order, se('s2'), se('s2'), false)).toBeNull();
    expect(planDrop(order, se('s2'), se('s1'), true)).toBeNull();
    expect(planDrop(order, se('s2'), se('s3'), false)).toBeNull();
  });
  it('is null on another workspace, a workspace row or an unknown row', () => {
    expect(planDrop(order, se('s1'), se('s4'), true)).toBeNull();
    expect(planDrop(order, se('s1'), ws('w1'), true)).toBeNull();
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
  it('moves a top-level session among the top-level sessions: to counts siblings', () => {
    expect(planDrop(tree, se('g'), se('a'), false)).toEqual({ to: 1, anchor: se('a'), after: false });
    expect(planDrop(tree, se('a'), se('g'), true)).toEqual({ to: 3, anchor: se('g'), after: true });
    expect(planDrop(tree, se('a'), se('e'), true)?.to).toBe(2);
    expect(planDrop(tree, se('a'), se('e'), false)).toBeNull(); // right before e = where it is
  });
  it('moves a child among its parent\'s children', () => {
    expect(planDrop(tree, se('d'), se('b'), false)).toEqual({ to: 1, anchor: se('b'), after: false });
    expect(planDrop(tree, se('b'), se('d'), true)?.to).toBe(2);
    expect(planDrop(tree, se('b'), se('d'), false)).toBeNull();
  });
  it('is null on a session that is not a sibling', () => {
    expect(planDrop(tree, se('b'), se('a'), false)).toBeNull(); // its parent
    expect(planDrop(tree, se('b'), se('c'), true)).toBeNull(); // its child
    expect(planDrop(tree, se('b'), se('f'), true)).toBeNull(); // another parent's child
    expect(planDrop(tree, se('a'), se('b'), true)).toBeNull(); // a top-level session over a child
    expect(planDrop(tree, se('c'), se('d'), true)).toBeNull(); // its parent's sibling
  });
});
