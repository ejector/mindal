// The renderer's DOM-free parts: the window's state and selection (`AppState`), the ordering
// of output around snapshots (`OutputGate`) and the navigation rules (`navigation.ts`).
import { describe, expect, it, vi } from 'vitest';
import { Model } from '../../src/core/model';
import type { EventMessage, Session, Split, Workspace } from '../../src/core/protocol';
import { needsAttention, nextAttention, sessionByNumber, shouldMarkSeen, stepSession } from '../../src/renderer/navigation';
import { OutputGate, type OutputBatch } from '../../src/renderer/output-gate';
import { AppState } from '../../src/renderer/state';

const ws = (id: string, sessions: string[], name = id): Workspace => ({ id, name, cwd: '/tmp', sessions, splits: [] });
const session = (id: string, workspace: string, extra: Partial<Session> = {}): Session => ({
  id,
  workspace,
  name: id,
  cwd: '/tmp',
  mode: 'shell',
  exec: null,
  shell: null,
  owner: 'user',
  parent: null,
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
  ...extra,
});

function loaded(): AppState {
  const state = new AppState();
  state.load({
    workspaces: [ws('ws_a', ['s_1', 's_2']), ws('ws_b', ['s_3'])],
    sessions: [session('s_1', 'ws_a'), session('s_2', 'ws_a'), session('s_3', 'ws_b')],
  });
  return state;
}

describe('AppState', () => {
  it('selects the first session on load and lists sessions in sidebar order', () => {
    const state = loaded();
    expect(state.selected).toBe('s_1');
    expect(state.selectedWorkspace).toBe('ws_a');
    expect(state.workspaceList().map((w) => w.id)).toEqual(['ws_a', 'ws_b']);
    expect(state.sessionsOf('ws_a').map((s) => s.id)).toEqual(['s_1', 's_2']);
    expect(state.flat().map((s) => s.id)).toEqual(['s_1', 's_2', 's_3']);
  });

  it('applies workspaces.reordered: known IDs in the event order, unknown ignored, missing kept at the end', () => {
    const state = loaded();
    state.apply({ event: 'workspace.created', data: ws('ws_c', []) });
    state.apply({ event: 'workspaces.reordered', data: { order: ['ws_b', 'ws_a', 'ws_c'] } });
    expect(state.workspaceList().map((w) => w.id)).toEqual(['ws_b', 'ws_a', 'ws_c']);
    expect(state.flat().map((s) => s.id)).toEqual(['s_3', 's_1', 's_2']);
    state.apply({ event: 'workspaces.reordered', data: { order: ['ws_x', 'ws_c'] } });
    expect(state.workspaceList().map((w) => w.id)).toEqual(['ws_c', 'ws_b', 'ws_a']);
  });

  it('applies a workspaces.reordered that arrives before load after the load', () => {
    const state = new AppState();
    state.apply({ event: 'workspaces.reordered', data: { order: ['ws_b', 'ws_a'] } });
    state.load({
      workspaces: [ws('ws_a', ['s_1']), ws('ws_b', ['s_3'])],
      sessions: [session('s_1', 'ws_a'), session('s_3', 'ws_b')],
    });
    expect(state.workspaceList().map((w) => w.id)).toEqual(['ws_b', 'ws_a']);
  });

  it('follows a reordered sessions list of workspace.updated', () => {
    const state = loaded();
    state.apply({ event: 'workspace.updated', data: ws('ws_a', ['s_2', 's_1']) });
    expect(state.sessionsOf('ws_a').map((s) => s.id)).toEqual(['s_2', 's_1']);
    expect(state.flat().map((s) => s.id)).toEqual(['s_2', 's_1', 's_3']);
  });

  it('applies events: created sessions appear once their workspace lists them, updates replace', () => {
    const state = loaded();
    const changed = vi.fn();
    state.onChange(changed);
    state.apply({ event: 'session.created', data: session('s_4', 'ws_b') });
    expect(state.sessionsOf('ws_b').map((s) => s.id)).toEqual(['s_3']);
    state.apply({ event: 'workspace.updated', data: ws('ws_b', ['s_3', 's_4']) });
    expect(state.sessionsOf('ws_b').map((s) => s.id)).toEqual(['s_3', 's_4']);
    state.apply({ event: 'session.updated', data: session('s_4', 'ws_b', { name: 'worker', title: 'vim' }) });
    expect(state.session('s_4')).toMatchObject({ name: 'worker', title: 'vim' });
    state.apply({ event: 'workspace.created', data: ws('ws_c', []) });
    expect(state.workspaceList().map((w) => w.id)).toEqual(['ws_a', 'ws_b', 'ws_c']);
    expect(changed).toHaveBeenCalledTimes(4);
    // A session created elsewhere does not take the selection.
    expect(state.selected).toBe('s_1');
  });

  it('applies session.viewer: the session’s viewer is set and cleared, the selection stays', () => {
    const state = loaded();
    const changed = vi.fn();
    state.onChange(changed);
    const viewer = { kind: 'markdown' as const, target: '/tmp/plan.md', js: false, revision: 1, line: null, column: null };
    state.apply({ event: 'session.viewer', data: session('s_2', 'ws_a', { viewer }) });
    expect(state.session('s_2')?.viewer).toEqual(viewer);
    expect(state.selected).toBe('s_1');
    state.apply({ event: 'session.viewer', data: session('s_2', 'ws_a') });
    expect(state.session('s_2')?.viewer).toBeNull();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('passes the selection to the session that takes the closed one’s place', () => {
    const state = loaded();
    state.select('s_2');
    state.apply({ event: 'session.closed', data: session('s_2', 'ws_a') });
    expect(state.selected).toBe('s_3');
    expect(state.selectedWorkspace).toBe('ws_b');
    state.apply({ event: 'session.closed', data: session('s_3', 'ws_b') });
    expect(state.selected).toBe('s_1');
    state.apply({ event: 'session.closed', data: session('s_1', 'ws_a') });
    expect(state.selected).toBeNull();
  });

  it('passes the selection of a closed session to the visible row, never to a hidden session', () => {
    // shell, A (folded: A1), X; X closes: the row before it is A, not the hidden A1.
    const state = new AppState();
    state.load({
      workspaces: [ws('ws_a', ['s_sh', 's_A', 's_A1', 's_X'])],
      sessions: [
        session('s_sh', 'ws_a'),
        session('s_A', 'ws_a', { folded: true }),
        session('s_A1', 'ws_a', { parent: 's_A' }),
        session('s_X', 'ws_a'),
      ],
    });
    state.select('s_X');
    state.apply({ event: 'session.closed', data: session('s_X', 'ws_a') });
    expect(state.selected).toBe('s_A');
    expect(state.selectedWorkspace).toBe('ws_a');
  });

  it('closing a workspace removes its sessions and moves the selected workspace', () => {
    const state = loaded();
    state.selectWorkspace('ws_b');
    state.select('s_3');
    state.apply({ event: 'session.closed', data: session('s_3', 'ws_b') });
    state.apply({ event: 'workspace.closed', data: ws('ws_b', ['s_3']) });
    expect(state.workspaceList().map((w) => w.id)).toEqual(['ws_a']);
    expect(state.selected).toBe('s_2');
    expect(state.selectedWorkspace).toBe('ws_a');
    state.apply({ event: 'workspace.closed', data: ws('ws_a', ['s_1', 's_2']) });
    expect(state.flat()).toEqual([]);
    expect(state.selected).toBeNull();
    expect(state.selectedWorkspace).toBeNull();
  });

  it('selects a session that appears in an empty window', () => {
    const state = new AppState();
    state.load({ workspaces: [ws('ws_a', [])], sessions: [] });
    expect(state.selected).toBeNull();
    expect(state.selectedWorkspace).toBe('ws_a');
    state.apply({ event: 'session.created', data: session('s_1', 'ws_a') });
    state.apply({ event: 'workspace.updated', data: ws('ws_a', ['s_1']) });
    expect(state.selected).toBe('s_1');
  });

  it('select and selectWorkspace ignore unknown IDs and notify only on change', () => {
    const state = loaded();
    const changed = vi.fn();
    state.onChange(changed);
    state.select('s_none');
    state.select('s_1');
    state.selectWorkspace('ws_none');
    expect(changed).not.toHaveBeenCalled();
    state.selectWorkspace('ws_b');
    expect(state.selectedWorkspace).toBe('ws_b');
    expect(state.selected).toBe('s_1');
    state.select('s_2');
    expect(state.selectedWorkspace).toBe('ws_a');
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('applies events that arrived before the first load on top of it, in order', () => {
    const state = new AppState();
    const early: EventMessage[] = [
      { event: 'session.created', data: session('s_2', 'ws_a') },
      { event: 'workspace.updated', data: ws('ws_a', ['s_1', 's_2']) },
      { event: 'session.closed', data: session('s_1', 'ws_a') },
    ];
    for (const message of early) state.apply(message);
    state.load({ workspaces: [ws('ws_a', ['s_1'])], sessions: [session('s_1', 'ws_a')] });
    expect(state.sessionIds()).toEqual(new Set(['s_2']));
    expect(state.selected).toBe('s_2');
  });

  it('keeps the selection across a reload of the state when the session still exists', () => {
    const state = loaded();
    state.select('s_3');
    state.load({ workspaces: [ws('ws_b', ['s_3'])], sessions: [session('s_3', 'ws_b')] });
    expect(state.selected).toBe('s_3');
  });

  it('lists the visible sessions: none under a folded session', () => {
    const state = new AppState();
    state.load({
      workspaces: [ws('ws_a', ['s_1', 's_2', 's_3']), ws('ws_b', ['s_4', 's_5'])],
      sessions: [
        session('s_1', 'ws_a', { folded: true }),
        session('s_2', 'ws_a', { parent: 's_1' }),
        session('s_3', 'ws_a'),
        session('s_4', 'ws_b'),
        session('s_5', 'ws_b', { parent: 's_4' }),
      ],
    });
    expect(state.visibleFlat().map((s) => s.id)).toEqual(['s_1', 's_3', 's_4', 's_5']);
    expect(state.flat().map((s) => s.id)).toEqual(['s_1', 's_2', 's_3', 's_4', 's_5']);
  });
});

describe('AppState splits', () => {
  const split = (id: string, sessions: string[], sizes = sessions.map(() => 1 / sessions.length)): Split => ({ id, sessions, sizes });
  /** ws_a: s_1, s_2, s_3, s_4 with the split sp_1 = [s_3, s_1, s_4]; ws_b: s_5. */
  function withSplit(): AppState {
    const state = new AppState();
    state.load({
      workspaces: [{ ...ws('ws_a', ['s_1', 's_2', 's_3', 's_4']), splits: [split('sp_1', ['s_3', 's_1', 's_4'], [0.5, 0.25, 0.25])] }, ws('ws_b', ['s_5'])],
      sessions: [session('s_1', 'ws_a'), session('s_2', 'ws_a'), session('s_3', 'ws_a'), session('s_4', 'ws_a'), session('s_5', 'ws_b')],
    });
    return state;
  }

  it('keeps each workspace’s splits from app.state and shows the selected session’s split', () => {
    const state = withSplit();
    expect(state.workspace('ws_a')?.splits.map((sp) => sp.id)).toEqual(['sp_1']);
    expect(state.splitOf('s_1')?.id).toBe('sp_1');
    expect(state.splitOf('s_2')).toBeUndefined();
    expect(state.splitOf('s_none')).toBeUndefined();
    expect(state.panes()).toEqual({
      split: 'sp_1',
      panes: [
        { session: 's_3', size: 0.5 },
        { session: 's_1', size: 0.25 },
        { session: 's_4', size: 0.25 },
      ],
    });
    expect(state.panes('s_2')).toEqual({ split: null, panes: [{ session: 's_2', size: 1 }] });
    expect(state.panes('s_none')).toEqual({ split: null, panes: [] });
  });

  it('follows workspace.updated: a new split, new sizes, an ended split', () => {
    const state = loaded();
    expect(state.panes()).toEqual({ split: null, panes: [{ session: 's_1', size: 1 }] });
    state.apply({ event: 'workspace.updated', data: { ...ws('ws_a', ['s_1', 's_2']), splits: [split('sp_1', ['s_1', 's_2'])] } });
    expect(state.panes().panes.map((p) => [p.session, p.size])).toEqual([
      ['s_1', 0.5],
      ['s_2', 0.5],
    ]);
    state.apply({ event: 'workspace.updated', data: { ...ws('ws_a', ['s_1', 's_2']), splits: [split('sp_1', ['s_1', 's_2'], [0.7, 0.3])] } });
    expect(state.panes('s_2').panes.map((p) => p.size)).toEqual([0.7, 0.3]);
    state.apply({ event: 'workspace.updated', data: ws('ws_a', ['s_1', 's_2']) });
    expect(state.panes()).toEqual({ split: null, panes: [{ session: 's_1', size: 1 }] });
  });

  it('leaves out a pane whose session the window does not know yet', () => {
    const state = loaded();
    state.apply({ event: 'workspace.updated', data: { ...ws('ws_a', ['s_1', 's_2', 's_9']), splits: [split('sp_1', ['s_1', 's_9', 's_2'], [0.5, 0.25, 0.25])] } });
    expect(state.panes()).toEqual({
      split: 'sp_1',
      panes: [
        { session: 's_1', size: 2 / 3 },
        { session: 's_2', size: 1 / 3 },
      ],
    });
    state.apply({ event: 'workspace.updated', data: { ...ws('ws_a', ['s_1', 's_2', 's_9']), splits: [split('sp_1', ['s_1', 's_9'])] } });
    expect(state.panes()).toEqual({ split: null, panes: [{ session: 's_1', size: 1 }] });
  });

  it('passes the selection of a closed pane to its right neighbour, else its left one', () => {
    const state = withSplit();
    state.select('s_1');
    // session.closed comes before the workspace.updated that drops it from the split.
    state.apply({ event: 'session.closed', data: session('s_1', 'ws_a') });
    expect(state.selected).toBe('s_4');
    expect(state.selectedWorkspace).toBe('ws_a');
    state.apply({ event: 'workspace.updated', data: { ...ws('ws_a', ['s_2', 's_3', 's_4']), splits: [split('sp_1', ['s_3', 's_4'], [2 / 3, 1 / 3])] } });
    state.apply({ event: 'session.closed', data: session('s_4', 'ws_a') });
    expect(state.selected).toBe('s_3');
    state.apply({ event: 'workspace.updated', data: ws('ws_a', ['s_2', 's_3']) });
    // Alone now: the sidebar rule again (the session that takes its place).
    state.apply({ event: 'session.closed', data: session('s_3', 'ws_a') });
    expect(state.selected).toBe('s_5');
  });

  it('passes the selection to the neighbour pane even when its row is under a folded session', () => {
    const state = new AppState();
    state.load({
      workspaces: [{ ...ws('ws_a', ['s_1', 's_P', 's_C']), splits: [split('sp_1', ['s_1', 's_C'])] }],
      sessions: [session('s_1', 'ws_a'), session('s_P', 'ws_a', { folded: true }), session('s_C', 'ws_a', { parent: 's_P' })],
    });
    state.select('s_1');
    state.apply({ event: 'session.closed', data: session('s_1', 'ws_a') });
    expect(state.selected).toBe('s_C');
  });

  it('a closed pane that is not selected keeps the selection', () => {
    const state = withSplit();
    state.select('s_3');
    state.apply({ event: 'session.closed', data: session('s_1', 'ws_a') });
    expect(state.selected).toBe('s_3');
  });

  it('closing a workspace with a split leaves the selection in another workspace', () => {
    const state = withSplit();
    state.select('s_1');
    state.apply({ event: 'workspace.closed', data: withSplit().workspace('ws_a')! });
    expect(state.selected).toBe('s_5');
    expect(state.selectedWorkspace).toBe('ws_b');
  });
});

describe('AppState during a move to another workspace', () => {
  /**
   * A Model with the workspaces A, B and C and sessions made by `build` (workspace, name, extra
   * params), and an AppState loaded from it. `move` runs a move and applies the Model's events one
   * by one, checking after each that every session is listed exactly once and that the selected
   * session stays; it returns the shown panes after each event.
   */
  function fed(build: (make: (workspace: string, name: string, extra?: Record<string, unknown>) => string) => void) {
    const model = new Model({ defaultCwd: '/home/u', now: () => 1000 });
    const a = model.createWorkspace({ name: 'A', cwd: '/a' }).id;
    const b = model.createWorkspace({ name: 'B', cwd: '/b' }).id;
    const c = model.createWorkspace({ name: 'C', cwd: '/c' }).id;
    build((workspace, name, extra = {}) => model.createSession({ workspace, name, ...extra }).id);
    const state = new AppState();
    state.load({ workspaces: model.listWorkspaces(), sessions: model.listSessions() });
    const queue: EventMessage[] = [];
    model.subscribe((message) => queue.push(message));
    const id = (name: string): string => model.listSessions().find((s) => s.name === name)!.id;
    const move = (name: string, params: Record<string, unknown>): string[][] => {
      const everyone = model.listSessions().map((s) => s.id).sort();
      const selected = state.selected;
      model.moveSession({ session: id(name), ...params });
      return queue.splice(0).map((message) => {
        state.apply(message);
        expect(state.flat().map((s) => s.id).sort(), message.event).toEqual(everyone);
        expect(state.selected, message.event).toBe(selected);
        return state.panes().panes.map((pane) => pane.session);
      });
    };
    const settled = (): void => {
      expect(state.flat()).toEqual(model.listSessions());
      expect(state.workspaceList()).toEqual(model.listWorkspaces());
    };
    return { state, a, b, c, id, move, settled };
  }

  it('shows every row once after each event; the selected workspace follows the selected session', () => {
    const { state, a, b, id, move, settled } = fed((make) => {
      const p = make('A', 'p');
      const s = make('A', 's', { parent: p });
      make('A', 's1', { parent: s });
      make('B', 'x');
    });
    state.select(id('s1')); // a descendant of the moved session
    expect(state.selectedWorkspace).toBe(a);
    expect(move('s', { toWorkspace: 'B', to: 1 })).toHaveLength(4);
    expect(state.selectedWorkspace).toBe(b);
    expect(state.sessionsOf(b).map((s) => s.name)).toEqual(['s', 's1', 'x']);
    settled();
  });

  it('keeps the workspace picked in the sidebar, and changes nothing when another session is selected', () => {
    const { state, a, b, id, move, settled } = fed((make) => {
      make('A', 's');
      make('A', 'other');
      make('B', 'x');
    });
    state.select(id('other'));
    move('s', { toWorkspace: 'B' });
    expect(state.selectedWorkspace).toBe(a);
    state.selectWorkspace(b);
    move('other', { toWorkspace: 'B' });
    move('other', { toWorkspace: 'A' });
    // Picked by hand or not, the selected workspace was the selected session's: it follows.
    expect(state.selectedWorkspace).toBe(a);
    state.selectWorkspace(b);
    move('other', { toWorkspace: 'A', to: 1 });
    expect(state.selectedWorkspace).toBe(b);
    settled();
  });

  it('a third workspace picked in the sidebar stays picked when the selected session moves away', () => {
    const { state, b, c, id, move, settled } = fed((make) => {
      make('A', 's');
      make('B', 'x');
    });
    state.select(id('s'));
    state.selectWorkspace(c);
    move('s', { toWorkspace: 'B' });
    expect(state.session(id('s'))!.workspace).toBe(b);
    expect(state.selectedWorkspace).toBe(c);
    settled();
  });

  it.each(['s', 's1', 's2'])('a split moved whole stays shown whole after every event (%s selected)', (selected) => {
    const { state, b, id, move, settled } = fed((make) => {
      const s = make('A', 's');
      const s1 = make('A', 's1', { parent: s, splitOf: s });
      make('A', 's2', { parent: s, splitOf: s1 });
      make('A', 'rest');
    });
    state.select(id(selected));
    const whole = [id('s'), id('s1'), id('s2')];
    expect(state.panes().panes.map((pane) => pane.session)).toEqual(whole);
    const shown = move('s', { toWorkspace: 'B' });
    expect(shown).toHaveLength(5);
    for (const panes of shown) expect(panes).toEqual(whole);
    expect(state.selectedWorkspace).toBe(b);
    settled();
  });

  it('a pane that leaves its split is shown alone, and the others stay', () => {
    const { state, id, move, settled } = fed((make) => {
      const l = make('A', 'l');
      const s = make('A', 's', { splitOf: l });
      make('A', 'r', { splitOf: s });
    });
    state.select(id('s'));
    expect(move('s', { toWorkspace: 'B' }).at(-1)).toEqual([id('s')]);
    expect(state.panes(id('l')).panes.map((pane) => pane.session)).toEqual([id('l'), id('r')]);
    settled();
  });
});

describe('AppState after a close with helpers', () => {
  /** A Model whose events feed an AppState, as the window gets them; `build` makes the sessions before the load. */
  function fed(build: (make: (name: string, extra?: Record<string, unknown>) => string) => void) {
    const model = new Model({ defaultCwd: '/home/u', now: () => 1000 });
    model.createWorkspace({ name: 'w', cwd: '/w' });
    const ids = new Map<string, string>();
    const make = (name: string, extra: Record<string, unknown> = {}): string => {
      const id = model.createSession({ workspace: 'w', name, ...extra }).id;
      ids.set(name, id);
      return id;
    };
    build(make);
    const state = new AppState();
    state.load({ workspaces: model.listWorkspaces(), sessions: model.listSessions() });
    model.subscribe((e) => state.apply(e));
    const id = (name: string): string => ids.get(name)!;
    const selectedName = (): string | undefined => model.getSession(state.selected!)?.name;
    const names = (): string[] => state.flat().map((s) => s.name);
    return { model, state, id, selectedName, names };
  }

  /** `x`, then `p` with a child `c` (and its child `g`) and a second child `d`, then `y`. */
  const tree = (make: (name: string, extra?: Record<string, unknown>) => string): void => {
    make('x');
    const p = make('p');
    const c = make('c', { parent: p });
    make('g', { parent: c });
    make('d', { parent: p });
    make('y');
  };

  it('moves the selection of the closed session to the row after its subtree', () => {
    const { model, state, id, selectedName, names } = fed(tree);
    state.select(id('p'));
    model.closeSession({ session: id('p'), withHelpers: true });
    expect(names()).toEqual(['x', 'y']);
    expect(selectedName()).toBe('y');
  });

  it("moves a selected helper's selection outside the subtree", () => {
    for (const helper of ['c', 'g', 'd']) {
      const { model, state, id, selectedName } = fed(tree);
      state.select(id(helper));
      model.closeSession({ session: id('p'), withHelpers: true });
      expect(selectedName()).toBe('y');
    }
  });

  it('moves the selection to the row before when the subtree ends the list', () => {
    const tail = (make: (name: string, extra?: Record<string, unknown>) => string): void => {
      make('x');
      const p = make('p');
      const c = make('c', { parent: p });
      make('g', { parent: c });
    };
    for (const selected of ['p', 'c', 'g']) {
      const { model, state, id, selectedName } = fed(tail);
      state.select(id(selected));
      model.closeSession({ session: id('p'), withHelpers: true });
      expect(selectedName()).toBe('x');
    }
    const { model, state, id, selectedName, names } = fed(tail);
    state.select(id('g'));
    model.closeSession({ session: id('c'), withHelpers: true });
    expect(names()).toEqual(['x', 'p']);
    expect(selectedName()).toBe('p');
  });

  it('moves the selection of a pane in a split made of subtree sessions outside the subtree', () => {
    const { model, state, id, selectedName } = fed((make) => {
      make('x');
      const p = make('p');
      const c = make('c', { parent: p });
      make('d', { parent: p, splitOf: c });
      make('y');
    });
    expect(state.splitOf(id('c'))?.sessions).toEqual([id('c'), id('d')]);
    state.select(id('d'));
    model.closeSession({ session: id('p'), withHelpers: true });
    expect(selectedName()).toBe('y');
  });

  it('passes the selection of a pane in a mixed split to its pane outside the subtree', () => {
    const { model, state, id, selectedName } = fed((make) => {
      const x = make('x');
      const p = make('p');
      make('c', { parent: p, splitOf: x });
      make('y');
    });
    state.select(id('c'));
    model.closeSession({ session: id('p'), withHelpers: true });
    expect(selectedName()).toBe('x');
  });
});

const batch = (firstSeq: number, lastSeq: number, data = `${firstSeq}-${lastSeq}`): OutputBatch => ({
  kind: 'data',
  session: 's_1',
  data,
  firstSeq,
  lastSeq,
});

describe('OutputGate', () => {
  it('holds output back until the snapshot and drops what the snapshot contains', () => {
    const gate = new OutputGate();
    expect(gate.attaching).toBe(true);
    expect(gate.push(batch(1, 2))).toEqual([]);
    expect(gate.push(batch(3, 3))).toEqual([]);
    expect(gate.push(batch(4, 5))).toEqual([]);
    // The snapshot contains chunks up to 3.
    expect(gate.ready(3)).toEqual([batch(4, 5)]);
    expect(gate.attaching).toBe(false);
    expect(gate.push(batch(6, 6))).toEqual([batch(6, 6)]);
    // A late batch the terminal already has is dropped.
    expect(gate.push(batch(5, 6))).toEqual([]);
  });

  it('starts over on a new attach (resync)', () => {
    const gate = new OutputGate();
    gate.ready(0);
    expect(gate.push(batch(1, 1))).toEqual([batch(1, 1)]);
    gate.begin();
    expect(gate.push(batch(2, 2))).toEqual([]);
    expect(gate.ready(10)).toEqual([]);
    expect(gate.push(batch(11, 12))).toEqual([batch(11, 12)]);
  });
});

describe('navigation', () => {
  const flat = [
    session('s_1', 'ws_a'),
    session('s_2', 'ws_a', { status: { state: 'done', msg: null, at: 1 } }),
    session('s_3', 'ws_b', { status: { state: 'working', msg: null, at: 1 } }),
    session('s_4', 'ws_b', { status: { state: 'blocked', msg: null, at: 1 } }),
  ];

  it('steps to the next and previous session, wrapping around', () => {
    expect(stepSession(flat, 's_1', 1)).toBe('s_2');
    expect(stepSession(flat, 's_4', 1)).toBe('s_1');
    expect(stepSession(flat, 's_1', -1)).toBe('s_4');
    expect(stepSession(flat, null, 1)).toBe('s_1');
    expect(stepSession(flat, null, -1)).toBe('s_4');
    expect(stepSession([], null, 1)).toBeNull();
  });

  it('picks a session by its number in the workspace', () => {
    expect(sessionByNumber(flat.slice(2), 1)).toBe('s_3');
    expect(sessionByNumber(flat.slice(2), 2)).toBe('s_4');
    expect(sessionByNumber(flat.slice(2), 3)).toBeNull();
  });

  it('jumps to the next blocked or done session after the selected one, the selected one last', () => {
    expect(nextAttention(flat, 's_1')).toBe('s_2');
    expect(nextAttention(flat, 's_2')).toBe('s_4');
    expect(nextAttention(flat, 's_4')).toBe('s_2');
    expect(nextAttention(flat, null)).toBe('s_2');
    expect(nextAttention([flat[1]!], 's_2')).toBe('s_2');
    expect(nextAttention([flat[0]!, flat[2]!], 's_1')).toBeNull();
  });

  it('marks a blocked or done session seen when it is opened or shown in the focused window', () => {
    const done = flat[1]!;
    const blocked = flat[3]!;
    expect(needsAttention(done)).toBe(true);
    expect(needsAttention(flat[2]!)).toBe(false);
    expect(shouldMarkSeen(done, { opened: true, focused: false })).toBe(true);
    expect(shouldMarkSeen(blocked, { opened: false, focused: true })).toBe(true);
    expect(shouldMarkSeen(done, { opened: false, focused: false })).toBe(false);
    expect(shouldMarkSeen(flat[0]!, { opened: true, focused: true })).toBe(false);
    expect(shouldMarkSeen(session('s_5', 'ws_a', { status: { state: 'error', msg: null, at: 1 } }), { opened: true, focused: true })).toBe(false);
    expect(shouldMarkSeen(undefined, { opened: true, focused: true })).toBe(false);
  });
});
