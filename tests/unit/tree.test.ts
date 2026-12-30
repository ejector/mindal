// The sidebar's session tree (`src/renderer/tree.ts`): depths, fold arrows, hidden rows, the
// status a folded row shows, ancestors and descendants.
import { describe, expect, it } from 'vitest';
import type { Session, StatusState } from '../../src/core/types';
import { ancestors, descendants, foldedAncestors, shownAs, treeRows, visibleSessions } from '../../src/renderer/tree';

const session = (id: string, parent: string | null, extra: Partial<Session> = {}): Session => ({
  id,
  workspace: 'ws_a',
  name: id,
  cwd: '/tmp',
  mode: 'shell',
  exec: null,
  shell: null,
  owner: 'user',
  parent,
  folded: false,
  userInput: 'unlocked',
  state: 'running',
  exitCode: null,
  title: '',
  status: { state: 'idle', msg: null, at: 0 },
  bar: [],
  split: null,
  splitPlace: null,
  viewer: null,
  overlay: null,
  ...extra,
});
const status = (state: StatusState, msg: string | null = null) => ({ status: { state, msg, at: 0 } });
const ids = (sessions: Session[]) => sessions.map((s) => s.id);

/** a (b (c), d), e, as the Model keeps it: pre-order. */
function tree(folded: string[] = [], extra: Record<string, Partial<Session>> = {}): Session[] {
  const s = (id: string, parent: string | null) => session(id, parent, { folded: folded.includes(id), ...extra[id] });
  return [s('a', null), s('b', 'a'), s('c', 'b'), s('d', 'a'), s('e', null)];
}

describe('treeRows', () => {
  it('gives a flat workspace depth 0, no children, nothing hidden', () => {
    const rows = treeRows([session('a', null), session('b', null)]);
    expect(rows.map((r) => [r.session.id, r.depth, r.hasChildren, r.hidden])).toEqual([
      ['a', 0, false, false],
      ['b', 0, false, false],
    ]);
  });
  it('gives depths and fold arrows at any depth', () => {
    expect(treeRows(tree()).map((r) => [r.session.id, r.depth, r.hasChildren, r.hidden])).toEqual([
      ['a', 0, true, false],
      ['b', 1, true, false],
      ['c', 2, false, false],
      ['d', 1, false, false],
      ['e', 0, false, false],
    ]);
  });
  it('hides every descendant of a folded session', () => {
    expect(treeRows(tree(['a'])).map((r) => r.hidden)).toEqual([false, true, true, true, false]);
    expect(treeRows(tree(['b'])).map((r) => r.hidden)).toEqual([false, false, true, false, false]);
    // A folded session under a folded one: still hidden, its own fold kept.
    expect(treeRows(tree(['a', 'b'])).map((r) => r.hidden)).toEqual([false, true, true, true, false]);
  });
  it('shows a session whose parent is not listed before it as top-level', () => {
    const rows = treeRows([session('x', 'gone'), session('y', 'z'), session('z', null)]);
    expect(rows.map((r) => r.depth)).toEqual([0, 0, 0]);
    expect(rows.map((r) => r.hasChildren)).toEqual([false, false, false]);
    expect(rows.map((r) => r.parent)).toEqual([null, null, null]);
    // Every helper uses the same tree: y has no ancestors, a folded z hides nothing.
    const listed = [session('y', 'z'), session('z', null, { folded: true })];
    expect(ancestors(listed, 'y')).toEqual([]);
    expect(foldedAncestors(listed, 'y')).toEqual([]);
    expect(shownAs(listed, 'y')).toBe('y');
    expect(descendants(listed, 'z')).toEqual([]);
  });
  it('gives each row its parent row\'s session', () => {
    expect(treeRows(tree()).map((r) => r.parent)).toEqual([null, 'a', 'b', 'a', null]);
  });
  it('shows a hidden blocked or done descendant on a folded row, blocked first', () => {
    const shown = (folded: string[], extra: Record<string, Partial<Session>>) =>
      treeRows(tree(folded, extra)).map((r) => r.status.state);
    expect(shown(['a'], { c: status('done') })).toEqual(['done', 'idle', 'done', 'idle', 'idle']);
    expect(shown(['a'], { c: status('done'), d: status('blocked') })[0]).toBe('blocked');
    expect(shown(['a'], { a: status('done'), d: status('blocked') })[0]).toBe('blocked');
    // Its own blocked wins a tie, a working one gives way to a hidden done.
    expect(treeRows(tree(['a'], { a: status('blocked', 'own'), c: status('blocked', 'child') }))[0]!.status.msg).toBe('own');
    expect(shown(['a'], { a: status('working'), c: status('done') })[0]).toBe('done');
    // A folded row without blocked/done below shows its own status; an unfolded one always does.
    expect(shown(['a'], { a: status('working'), b: status('error') })[0]).toBe('working');
    expect(shown([], { a: status('working'), c: status('blocked') })[0]).toBe('working');
    // The first one in display order wins a tie.
    expect(treeRows(tree(['a'], { c: status('done', 'c'), d: status('done', 'd') }))[0]!.status.msg).toBe('c');
    // A folded leaf (its children closed) shows its own status.
    expect(treeRows([session('x', null, { folded: true, ...status('idle') })])[0]!.status.state).toBe('idle');
  });
});

describe('visible sessions, ancestors and descendants', () => {
  it('lists the visible sessions', () => {
    expect(ids(visibleSessions(tree()))).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(ids(visibleSessions(tree(['a'])))).toEqual(['a', 'e']);
    expect(ids(visibleSessions(tree(['b'])))).toEqual(['a', 'b', 'd', 'e']);
  });
  it('gives ancestors nearest first and descendants in display order', () => {
    expect(ancestors(tree(), 'c')).toEqual(['b', 'a']);
    expect(ancestors(tree(), 'e')).toEqual([]);
    expect(ancestors(tree(), 'nope')).toEqual([]);
    expect(descendants(tree(), 'a')).toEqual(['b', 'c', 'd']);
    expect(descendants(tree(), 'b')).toEqual(['c']);
    expect(descendants(tree(), 'e')).toEqual([]);
  });
  it('gives the folded ancestors to unfold and the visible row a hidden session is under', () => {
    expect(foldedAncestors(tree(['a', 'b']), 'c')).toEqual(['b', 'a']);
    expect(foldedAncestors(tree(['b']), 'c')).toEqual(['b']);
    expect(foldedAncestors(tree(), 'c')).toEqual([]);
    expect(shownAs(tree(['a', 'b']), 'c')).toBe('a');
    expect(shownAs(tree(['b']), 'c')).toBe('b');
    expect(shownAs(tree(['b']), 'd')).toBe('d');
  });
});
