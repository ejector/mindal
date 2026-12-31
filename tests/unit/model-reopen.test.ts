// The Model's list of recently closed sessions and the reopen (`closeSession`, `closedEntry`,
// `reopenSession`).
import { describe, expect, it, vi } from 'vitest';
import { MAX_CLOSED_PER_KIND, Model } from '../../src/core/model';
import { parseSavedState } from '../../src/core/persistence';
import { MindalError, type ErrorCode, type EventMessage, type SessionId } from '../../src/core/protocol';

const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';

function setup() {
  let clock = 1000;
  const dropped: SessionId[][] = [];
  const model = new Model({ defaultCwd: '/home/u', now: () => clock, onClosedDropped: (ids) => dropped.push(ids) });
  const events: EventMessage[] = [];
  model.subscribe((e) => events.push(e));
  const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
  const add = (name: string, extra: Record<string, unknown> = {}): SessionId =>
    model.createSession({ workspace: ws.id, name, ...extra }).id;
  /** The workspace's sessions as `name` or `name<parent name`, in order. */
  const tree = (): string[] =>
    model.listSessions({ workspace: ws.id }).map((s) => (s.parent ? `${s.name}<${model.getSession(s.parent)!.name}` : s.name));
  return { model, events, ws, add, tree, dropped, tick: () => (clock += 1) };
}

function expectError(fn: () => unknown, code: ErrorCode, message?: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(MindalError);
    expect((err as MindalError).code).toBe(code);
    if (message !== undefined) expect((err as MindalError).message).toBe(message);
    return;
  }
  throw new Error(`expected a ${code} error`);
}

describe('recording closes', () => {
  it('records a plain close with the session saved, its place, restore line, Claude id and kind', () => {
    const { model, ws, add } = setup();
    const p = add('p');
    const a = add('a', { parent: p });
    const t = add('t', { parent: p, cwd: '/w/t' });
    const c1 = add('c1', { parent: t });
    const c2 = add('c2', { parent: t });
    const b = add('b', { parent: p });
    model.setRestoreLine(t, { line: 'claude', cwd: '/w/t' });
    model.setClaudeSession(t, CLAUDE_ID);
    model.closeSession({ session: t });
    expect(model.isListedClosed(t)).toBe(true);
    expect(model.isListedClosed(c1)).toBe(false);
    const entry = model.closedEntry({});
    expect(entry).toEqual({
      by: 'agent',
      at: 1000,
      sessions: [
        {
          id: t,
          workspace: ws.id,
          name: 't',
          cwd: '/w/t',
          mode: 'shell',
          exec: null,
          shell: null,
          owner: 'user',
          parent: p,
          folded: false,
          userInput: 'unlocked',
          state: 'running',
          exitCode: null,
          title: '',
          restoreLine: { line: 'claude', cwd: '/w/t' },
          claudeSession: CLAUDE_ID,
          prev: a,
          next: b,
          movedChildren: [c1, c2],
        },
      ],
    });
    // The children moved up as before.
    expect(model.getSession(c1)!.parent).toBe(p);
    expect(model.isIdTaken(t)).toBe(true);
    expect(model.retiredIds()).toContain(t);
  });

  it('records a with-helpers close as one entry with the whole subtree in tree order', () => {
    const { model, add } = setup();
    const a = add('a');
    const a1 = add('a1', { parent: a });
    const a11 = add('a11', { parent: a1 });
    const a2 = add('a2', { parent: a });
    const b = add('b');
    model.closeSession({ session: a, withHelpers: true }, 'window');
    const entry = model.closedEntry({});
    expect(entry.by).toBe('window');
    expect(entry.sessions.map((s) => [s.id, s.parent, s.prev, s.next, s.movedChildren])).toEqual([
      [a, null, null, b, []],
      [a1, a, null, null, []],
      [a11, a1, null, null, []],
      [a2, a, null, null, []],
    ]);
    for (const id of [a, a1, a11, a2]) expect(model.isListedClosed(id)).toBe(true);
  });

  it('records the window kind only from the second argument; a by param is ignored', () => {
    const { model, add } = setup();
    const ids = [add('a'), add('b'), add('c')];
    model.closeSession({ session: ids[0] }, 'window');
    model.closeSession({ session: ids[1], by: 'window' });
    model.closeSession({ session: ids[2] });
    expect(model.exportState().closed!.map((e) => e.by)).toEqual(['agent', 'agent', 'window']);
  });

  it('a reopenLine that throws still closes the session and records the entry with no line', () => {
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args));
    try {
      const model = new Model({
        defaultCwd: '/home/u',
        reopenLine: () => {
          throw new Error('bad line');
        },
      });
      const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
      const a = model.createSession({ workspace: ws.id, name: 'a' }).id;
      model.setRestoreLine(a, { line: 'claude', cwd: '/w' });
      model.closeSession({ session: a });
      expect(model.getSession(a)).toBeUndefined();
      expect(model.isListedClosed(a)).toBe(true);
      expect(model.closedEntry({ session: a }).sessions[0]).not.toHaveProperty('restoreLine');
      expect(errors).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves out a restore line and Claude id still the ones load read', () => {
    const { model: source, add } = setup();
    const a = add('a');
    const b = add('b');
    for (const id of [a, b]) {
      source.setRestoreLine(id, { line: 'claude', cwd: '/w' });
      source.setClaudeSession(id, CLAUDE_ID);
    }
    const model = new Model({ defaultCwd: '/home/u', now: () => 5 });
    model.load(source.exportState());
    model.closeSession({ session: a });
    const stale = model.closedEntry({ session: a }).sessions[0]!;
    expect(stale).not.toHaveProperty('restoreLine');
    expect(stale).not.toHaveProperty('claudeSession');
    // Set again in this run (a command started, a status line reported): recorded.
    model.setRestoreLine(b, { line: 'claude', cwd: '/w' });
    model.setClaudeSession(b, CLAUDE_ID);
    model.closeSession({ session: b });
    expect(model.closedEntry({ session: b }).sessions[0]).toMatchObject({ restoreLine: { line: 'claude', cwd: '/w' }, claudeSession: CLAUDE_ID });
  });

  it('a workspace close records nothing and drops its entries; other workspaces keep theirs', () => {
    const { model, add, dropped } = setup();
    const other = model.createWorkspace({ name: 'o' });
    const x = model.createSession({ workspace: other.id }).id;
    const a = add('a');
    const a1 = add('a1', { parent: a });
    add('kept');
    model.closeSession({ session: a, withHelpers: true });
    model.closeSession({ session: x });
    model.closeWorkspace({ workspace: 'w' });
    expect(model.exportState().closed!.map((e) => e.sessions[0]!.id)).toEqual([x]);
    expect(dropped).toEqual([[a, a1]]);
    expect(model.isIdTaken(a)).toBe(true);
    expect(model.isListedClosed(a)).toBe(false);
  });

  it('keeps the newest entries of each kind on its own', () => {
    const { model, add, dropped } = setup();
    const windowIds: SessionId[] = [];
    for (let i = 0; i < 3; i++) {
      windowIds.push(add(`w${i}`));
      model.closeSession({ session: windowIds[i] }, 'window');
    }
    const agentIds: SessionId[] = [];
    for (let i = 0; i < MAX_CLOSED_PER_KIND + 2; i++) {
      agentIds.push(add(`a${i}`));
      model.closeSession({ session: agentIds[i] });
    }
    const closed = model.exportState().closed!;
    expect(closed.filter((e) => e.by === 'window').map((e) => e.sessions[0]!.id)).toEqual([...windowIds].reverse());
    expect(closed.filter((e) => e.by === 'agent').map((e) => e.sessions[0]!.id)).toEqual(agentIds.slice(2).reverse());
    expect(dropped).toEqual([[agentIds[0]], [agentIds[1]]]);
    // A dropped ID stays retired: never handed out again.
    expect(model.isIdTaken(agentIds[0]!)).toBe(true);
    expect(() => model.closedEntry({ session: agentIds[0] })).toThrow(/Closed session not found/);
  });

  it("an agent's close after a window close leaves the window's newest entry on the window's close", () => {
    const { model, add } = setup();
    const mine = add('mine');
    const helper = add('helper');
    model.closeSession({ session: mine }, 'window');
    model.closeSession({ session: helper });
    expect(model.closedEntry({ by: 'window' }).sessions[0]!.id).toBe(mine);
    expect(model.closedEntry({ by: 'agent' }).sessions[0]!.id).toBe(helper);
    expect(model.closedEntry({}).sessions[0]!.id).toBe(helper);
    expect(model.closedEntry({ session: mine }).sessions[0]!.id).toBe(mine);
    expect(model.reopenSession({ by: 'window' }).id).toBe(mine);
    expectError(() => model.reopenSession({ by: 'window' }), 'not_found', 'No closed session to reopen');
    expect(model.reopenSession({}).id).toBe(helper);
  });
});

describe('reopening', () => {
  it('brings the session back under its ID at its place, as a new idle shell', () => {
    const { model, events, add, tree, tick } = setup();
    const p = add('p');
    add('a', { parent: p });
    const t = add('t', { parent: p, exec: 'sleep 9', owner: p });
    add('b', { parent: p });
    model.setRestoreLine(t, { line: 'claude', cwd: '/w' });
    model.setClaudeSession(t, CLAUDE_ID);
    model.setTitle(t, 'title');
    model.setStatus({ session: t, state: 'working', msg: 'busy' });
    model.setBar({ session: t, items: [{ type: 'text', text: 'x' }] });
    model.setExited(t, 3);
    model.closeSession({ session: t });
    tick();
    events.length = 0;
    const back = model.reopenSession({});
    expect(back).toMatchObject({
      id: t,
      name: 't',
      parent: p,
      mode: 'shell',
      exec: null,
      shell: null,
      owner: p,
      userInput: 'locked',
      state: 'running',
      exitCode: null,
      title: '',
      status: { state: 'idle', msg: null, at: 1001 },
      bar: [],
      split: null,
      splitPlace: null,
      folded: false,
    });
    expect(tree()).toEqual(['p', 'a<p', 't<p', 'b<p']);
    expect(model.restoreLineOf(t)).toBeNull();
    expect(model.claudeSessionOf(t)).toBeNull();
    expect(model.isListedClosed(t)).toBe(false);
    expect(model.retiredIds()).not.toContain(t);
    expect(model.isIdTaken(t)).toBe(true);
    expect(events.map((e) => e.event)).toEqual(['session.created', 'workspace.updated']);
    // Its next close retires it again.
    model.closeSession({ session: t });
    expect(model.retiredIds()).toContain(t);
    expect(model.reopenSession({ session: t }).id).toBe(t);
  });

  it('brings a session back with its own shell; one that followed the setting still follows it', () => {
    const { model, events, add } = setup();
    const own = add('own', { shell: '/bin/zsh -l' });
    const own1 = add('own1', { parent: own, shell: 'cmd' });
    const follows = add('follows');
    model.closeSession({ session: own, withHelpers: true });
    model.closeSession({ session: follows });
    expect(model.closedEntry({ session: own }).sessions.map((s) => s.shell)).toEqual(['/bin/zsh -l', 'cmd']);
    events.length = 0;
    expect(model.reopenSession({ session: follows }).shell).toBeNull();
    expect(model.reopenSession({ session: own }).shell).toBe('/bin/zsh -l');
    expect(model.getSession(own1)!.shell).toBe('cmd');
    expect(events.filter((e) => e.event === 'session.created').map((e) => (e.data as { shell: unknown }).shell)).toEqual([null, '/bin/zsh -l', 'cmd']);

    // A closed session saved by an older Mindal (no field) comes back following the setting.
    const gone = add('gone');
    model.closeSession({ session: gone });
    const state = model.exportState();
    for (const entry of state.closed!) for (const s of entry.sessions) delete (s as { shell?: unknown }).shell;
    const loaded = new Model({ defaultCwd: '/home/u' });
    loaded.load(state);
    expect(loaded.reopenSession({ session: gone }).shell).toBeNull();
  });

  it('goes to the top level when its parent is closed', () => {
    const { model, add, tree } = setup();
    add('x');
    const p = add('p');
    const t = add('t', { parent: p });
    add('y');
    model.closeSession({ session: t });
    model.closeSession({ session: p });
    model.reopenSession({ session: t });
    expect(tree()).toEqual(['x', 'y', 't']);
  });

  it('goes after its previous sibling, else before its next one, else last', () => {
    const { model, add, tree } = setup();
    const p = add('p');
    const a = add('a', { parent: p });
    add('a1', { parent: a });
    const t = add('t', { parent: p });
    const b = add('b', { parent: p });
    add('c', { parent: p });
    // After the previous sibling's whole block.
    model.closeSession({ session: t });
    model.moveSession({ session: b, to: 'last' });
    model.reopenSession({});
    expect(tree()).toEqual(['p', 'a<p', 'a1<a', 't<p', 'c<p', 'b<p']);
    // The previous sibling gone: before the next one.
    model.moveSession({ session: b, after: t });
    model.closeSession({ session: t });
    model.closeSession({ session: a, withHelpers: true });
    add('d', { parent: p });
    model.reopenSession({ session: t });
    expect(tree()).toEqual(['p', 't<p', 'b<p', 'c<p', 'd<p']);
    // Neither left: the parent's last child, after its descendants.
    model.closeSession({ session: t });
    model.closeSession({ session: b });
    add('d1', { parent: model.resolveSession({ session: 'd', workspace: 'w' }).id });
    model.reopenSession({ session: t });
    expect(tree()).toEqual(['p', 'c<p', 'd<p', 'd1<d', 't<p']);
  });

  it('a previous sibling that has another parent now does not count', () => {
    const { model, add, tree } = setup();
    const a = add('a');
    const t = add('t');
    const z = add('z');
    model.closeSession({ session: t });
    model.closeSession({ session: z });
    add('q');
    // `a` moved under `q`: no longer a top-level sibling; `z` is closed: last.
    model.closeSession({ session: a });
    add('r');
    model.reopenSession({ session: t });
    expect(tree()).toEqual(['q', 'r', 't']);
  });

  it('brings a with-helpers close back whole in its tree, also when a helper is named', () => {
    const { model, events, add, tree } = setup();
    const a = add('a', { cwd: '/w/a' });
    const a1 = add('a1', { parent: a });
    const a11 = add('a11', { parent: a1 });
    const a2 = add('a2', { parent: a });
    add('b');
    model.foldSession({ session: a1, folded: true });
    model.closeSession({ session: a, withHelpers: true });
    expect(tree()).toEqual(['b']);
    events.length = 0;
    const back = model.reopenSession({ session: a11 });
    expect(back.id).toBe(a11);
    expect(tree()).toEqual(['a', 'a1<a', 'a11<a1', 'a2<a', 'b']);
    expect(model.getSession(a1)!.folded).toBe(true);
    expect(events.map((e) => [e.event, (e.data as { id: string }).id])).toEqual([
      ['session.created', a],
      ['session.created', a1],
      ['session.created', a11],
      ['session.created', a2],
      ['workspace.updated', model.getSession(a)!.workspace],
    ]);
  });

  it('moves helpers that moved up at a plain close back under it, in their saved order; a closed one stays closed', () => {
    const { model, events, add, tree } = setup();
    const p = add('p');
    const t = add('t', { parent: p });
    const c1 = add('c1', { parent: t });
    add('c11', { parent: c1 });
    const c2 = add('c2', { parent: t });
    const c3 = add('c3', { parent: t });
    const b = add('b', { parent: p });
    add('q');
    model.closeSession({ session: t });
    expect(tree()).toEqual(['p', 'c1<p', 'c11<c1', 'c2<p', 'c3<p', 'b<p', 'q']);
    // c2 moved after b, still under p; c3 closed.
    model.moveSession({ session: c2, after: b });
    model.closeSession({ session: c3 });
    expect(tree()).toEqual(['p', 'c1<p', 'c11<c1', 'b<p', 'c2<p', 'q']);
    events.length = 0;
    model.reopenSession({ session: t });
    expect(tree()).toEqual(['p', 't<p', 'c1<t', 'c11<c1', 'c2<t', 'b<p', 'q']);
    expect(events.map((e) => [e.event, (e.data as { id: string }).id])).toEqual([
      ['session.created', t],
      ['session.updated', c1],
      ['session.updated', c2],
      ['workspace.updated', model.getSession(t)!.workspace],
    ]);
  });

  it('moves a helper listed twice in movedChildren back once', () => {
    const { model: source, add } = setup();
    const t = add('t');
    const c1 = add('c1', { parent: t });
    add('c11', { parent: c1 });
    source.closeSession({ session: t });
    const state = source.exportState();
    state.closed![0]!.sessions[0]!.movedChildren = [c1, c1];
    const model = new Model({ defaultCwd: '/home/u', now: () => 5 });
    model.load(state);
    model.reopenSession({ session: t });
    expect(model.listSessions().map((s) => s.name)).toEqual(['t', 'c1', 'c11']);
    expect(model.getSession(c1)!.parent).toBe(t);
    const again = new Model({ defaultCwd: '/home/u' });
    again.load(model.exportState());
    expect(again.listSessions().map((s) => s.name)).toEqual(['t', 'c1', 'c11']);
  });

  it('leaves a moved-up helper that now has another parent where it is', () => {
    const { model, add, tree } = setup();
    const p = add('p');
    const t = add('t', { parent: p });
    const c1 = add('c1', { parent: t });
    add('c2', { parent: t });
    model.closeSession({ session: t });
    // p closes alone: c1 and c2 move up to the top level, no longer under p.
    model.closeSession({ session: p });
    expect(tree()).toEqual(['c1', 'c2']);
    model.reopenSession({ session: t });
    expect(tree()).toEqual(['c1', 'c2', 't']);
    expect(model.getSession(c1)!.parent).toBeNull();
    // Reopening p brings back under it the children that moved up at its close (c1, c2), not t.
    model.reopenSession({ session: p });
    expect(tree()).toEqual(['p', 'c1<p', 'c2<p', 't']);
  });

  it('suffixes a name that is taken now, and keeps the names of one entry apart', () => {
    const { model, add, tree } = setup();
    const a = add('a');
    add('a-2', { parent: a });
    model.closeSession({ session: a, withHelpers: true });
    add('a');
    model.reopenSession({});
    expect(tree()).toEqual(['a', 'a-2', 'a-2-2<a-2']);
  });

  it('comes back folded only when it has children after the reopen', () => {
    const { model, add } = setup();
    const t = add('t');
    add('c', { parent: t });
    model.foldSession({ session: t, folded: true });
    model.closeSession({ session: t });
    model.closeSession({ session: model.resolveSession({ session: 'c', workspace: 'w' }).id });
    expect(model.reopenSession({ session: t }).folded).toBe(false);
    // Folded with its moved-back child.
    const u = add('u');
    add('d', { parent: u });
    model.foldSession({ session: u, folded: true });
    model.closeSession({ session: u });
    expect(model.reopenSession({ session: u }).folded).toBe(true);
  });

  it('answers not_found with nothing to reopen and for an unknown ID; refuses a bad by', () => {
    const { model, add } = setup();
    expectError(() => model.reopenSession({}), 'not_found', 'No closed session to reopen');
    expectError(() => model.closedEntry({ by: 'window' }), 'not_found', 'No closed session to reopen');
    expectError(() => model.reopenSession({ session: 's_zzzz' }), 'not_found', 'Closed session not found: s_zzzz');
    const live = add('live');
    expectError(() => model.reopenSession({ session: live }), 'not_found', `Closed session not found: ${live}`);
    expectError(() => model.reopenSession({ by: 'someone' }), 'invalid_params');
    expectError(() => model.reopenSession({ session: 5 }), 'invalid_params');
  });

  /** `a` with `a1` (with `a11`) and `a2` was closed as a whole; then the process of `found` turns up. */
  const withFound = (found: 'a' | 'a1' | 'a11' | 'a2') => {
    const { model, add, ws, tree, dropped } = setup();
    const a = add('a');
    const a1 = add('a1', { parent: a });
    const ids = { a, a1, a11: add('a11', { parent: a1 }), a2: add('a2', { parent: a }) };
    add('b');
    model.closeSession({ session: a, withHelpers: true });
    model.addFoundSession({ id: ids[found], name: found, cwd: '/w', mode: 'shell', exec: null, shell: null });
    expect(tree()).toEqual(['b', found]);
    // What is left is a valid entry for a later start too.
    const state = model.exportState();
    expect(parseSavedState({ version: 1, ...state }).closed).toEqual(state.closed);
    expect(state.closed!.map((entry) => entry.sessions.map((s) => s.name))).toEqual([['a', 'a1', 'a11', 'a2'].filter((name) => name !== found)]);
    expect(state.retiredIds).not.toContain(ids[found]);
    expect(dropped).toEqual([]);
    return { model, ids, ws, tree };
  };

  it.each([
    // The top goes back to its place, and those below the one that was found to its parent.
    ['a1', ['a', 'a11<a', 'a2<a', 'b', 'a1']],
    ['a11', ['a', 'a1<a', 'a2<a', 'b', 'a11']],
    ['a2', ['a', 'a1<a', 'a11<a1', 'b', 'a2']],
    // Without the top the next one is it, below the one that was found.
    ['a', ['b', 'a', 'a1<a', 'a11<a1', 'a2<a1']],
  ] as const)('brings back the others of a close when %s was found by its process', (found, expected) => {
    const { model, tree } = withFound(found);
    model.reopenSession({});
    expect(tree()).toEqual(expected);
    expect(model.exportState()).not.toHaveProperty('closed');
  });

  it('brings the helpers of a found session back on the top level when that is gone again, and drops an entry with nobody left', () => {
    const { model, ids, tree } = withFound('a');
    model.closeSession({ session: ids.a });
    model.reopenSession({ session: ids.a11 });
    expect(tree()).toEqual(['b', 'a1', 'a11<a1', 'a2<a1']);
    model.addFoundSession({ id: ids.a, name: 'a', cwd: '/w', mode: 'shell', exec: null, shell: null });
    expect(model.exportState()).not.toHaveProperty('closed');
  });

  it('survives exportState and load: the list, the retired IDs and a reopen after it', () => {
    const { model: source, add, ws } = setup();
    const a = add('a');
    const a1 = add('a1', { parent: a });
    const b = add('b');
    source.setRestoreLine(b, { line: 'claude', cwd: '/w' });
    source.setClaudeSession(b, CLAUDE_ID);
    source.closeSession({ session: a, withHelpers: true }, 'window');
    source.closeSession({ session: b });
    const state = source.exportState();
    expect(state.closed!.map((e) => [e.by, e.sessions.map((s) => s.id)])).toEqual([
      ['agent', [b]],
      ['window', [a, a1]],
    ]);
    expect(state.retiredIds).toEqual(expect.arrayContaining([a, a1, b]));

    const model = new Model({ defaultCwd: '/home/u', now: () => 5 });
    model.load(state);
    expect(model.exportState()).toEqual(state);
    expect(model.closedEntry({ session: b }).sessions[0]).toMatchObject({ restoreLine: { line: 'claude', cwd: '/w' }, claudeSession: CLAUDE_ID });
    expect(model.reopenSession({ by: 'window' }).id).toBe(a);
    expect(model.listSessions({ workspace: ws.id }).map((s) => s.id)).toEqual([a, a1]);
    expect(model.exportState().closed!.map((e) => e.sessions[0]!.id)).toEqual([b]);
    // A model with nothing closed writes no `closed` key.
    const empty = new Model({ defaultCwd: '/home/u' });
    expect(empty.exportState()).not.toHaveProperty('closed');
  });
});
