import { describe, expect, it } from 'vitest';
import { planDrop, type DragItem, type OrderedWorkspace } from '../../src/renderer/drag-order';

const order: OrderedWorkspace[] = [
  { id: 'w1', sessions: ['s1', 's2', 's3'] },
  { id: 'w2', sessions: ['s4'] },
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
  it('targets the whole group when a session row is hovered', () => {
    expect(planDrop(order, ws('w3'), se('s2'), false)).toEqual({ to: 1, anchor: ws('w1'), after: false });
    expect(planDrop(order, ws('w1'), se('s4'), true)?.anchor).toEqual(ws('w2'));
    expect(planDrop(order, ws('w1'), se('s2'), true)).toBeNull(); // inside itself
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
