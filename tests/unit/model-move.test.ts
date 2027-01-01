// The Model's move of a session to another workspace (`moveSession` with `toWorkspace`).
import { describe, expect, it } from 'vitest';
import { Model } from '../../src/core/model';
import { parseSavedState } from '../../src/core/persistence';
import { MindalError, type ErrorCode, type EventMessage, type Session, type SessionId } from '../../src/core/protocol';

function setup() {
  const dropped: SessionId[][] = [];
  const model = new Model({ defaultCwd: '/home/u', now: () => 1000, onClosedDropped: (ids) => dropped.push(ids) });
  const events: EventMessage[] = [];
  model.subscribe((e) => events.push(e));
  const a = model.createWorkspace({ name: 'A', cwd: '/a' }).id;
  const b = model.createWorkspace({ name: 'B', cwd: '/b' }).id;
  const add = (workspace: string, name: string, extra: Record<string, unknown> = {}): SessionId =>
    model.createSession({ workspace, name, ...extra }).id;
  return { model, events, a, b, add, dropped };
}

/** A workspace's sessions as `name` or `name<parent name`, in order. */
function tree(model: Model, workspace: string): string[] {
  return model.listSessions({ workspace }).map((s) => (s.parent ? `${s.name}<${model.getSession(s.parent)!.name}` : s.name));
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

/** `event name-or-id` of each event, in order. */
const brief = (events: EventMessage[]): string[] => events.map((e) => `${e.event} ${(e.data as { name?: string }).name ?? ''}`);

/** The model after a restart: its state saved, parsed and loaded again. */
function restarted(model: Model): Model {
  const next = new Model({ defaultCwd: '/home/u' });
  next.load(parseSavedState(JSON.parse(JSON.stringify({ version: 1, ...model.exportState() }))));
  return next;
}

describe('the place in the target workspace', () => {
  it('goes last by default, or to the given place among the top-level sessions', () => {
    const { model, a, b, add } = setup();
    const s = add(a, 's');
    add(a, 'rest');
    const x = add(b, 'x');
    add(b, 'x1', { parent: x });
    const y = add(b, 'y');
    const move = (place: Record<string, unknown>): string[] => {
      const moved = model.moveSession({ session: s, toWorkspace: 'B', ...place });
      const names = tree(model, b);
      expect(moved).toMatchObject({ id: s, workspace: b, parent: null, position: names.indexOf('s') + 1 });
      expect(tree(model, a)).toEqual(['rest']);
      model.moveSession({ session: s, toWorkspace: a });
      return names;
    };
    expect(move({})).toEqual(['x', 'x1<x', 'y', 's']);
    expect(move({ to: 'last' })).toEqual(['x', 'x1<x', 'y', 's']);
    expect(move({ to: 1 })).toEqual(['s', 'x', 'x1<x', 'y']);
    expect(move({ to: 2 })).toEqual(['x', 'x1<x', 's', 'y']);
    expect(move({ to: 3 })).toEqual(['x', 'x1<x', 'y', 's']);
    expect(move({ before: x })).toEqual(['s', 'x', 'x1<x', 'y']);
    expect(move({ after: 'x' })).toEqual(['x', 'x1<x', 's', 'y']);
    expect(move({ before: 'y' })).toEqual(['x', 'x1<x', 's', 'y']);
    expect(move({ after: y })).toEqual(['x', 'x1<x', 'y', 's']);
  });

  it('moves into an empty workspace, by the session name and the target ID', () => {
    const { model, a, b, add } = setup();
    const s = add(a, 's');
    expectError(() => model.moveSession({ session: s, toWorkspace: b, to: 2 }), 'invalid_params', 'to 2 is past the 1 place at the top level of workspace B');
    expect(model.moveSession({ session: 's', workspace: 'A', toWorkspace: b })).toMatchObject({ workspace: b, position: 1 });
    expect(tree(model, a)).toEqual([]);
    expect(tree(model, b)).toEqual(['s']);
  });

  it('refuses a wrong place or target and changes nothing', () => {
    const { model, events, a, b, add } = setup();
    const p = add(a, 'p');
    const s = add(a, 's', { parent: p });
    add(a, 'side', { splitOf: s });
    model.foldSession({ session: p, folded: true });
    const x = add(b, 'x');
    const x1 = add(b, 'x1', { parent: x });
    const before = model.exportState();
    events.length = 0;
    const move = (params: Record<string, unknown>) => () => model.moveSession({ session: s, toWorkspace: b, ...params });
    expectError(move({ after: x1 }), 'invalid_params', `Session x1 (${x1}) is not a top-level session of workspace B`);
    expectError(move({ before: 'x1' }), 'invalid_params', `Session x1 (${x1}) is not a top-level session of workspace B`);
    expectError(move({ before: p }), 'invalid_params', `before names a session of another workspace: ${p}`);
    expectError(move({ after: s }), 'invalid_params', `after names a session of another workspace: ${s}`);
    expectError(move({ after: 's_zzzz' }), 'not_found');
    expectError(move({ after: 'p' }), 'not_found'); // a name is looked up in the target
    expectError(move({ to: 3 }), 'invalid_params', 'to 3 is past the 2 places at the top level of workspace B');
    expectError(move({ to: 0 }), 'invalid_params');
    expectError(move({ to: 1, before: x }), 'invalid_params', 'Give at most one of to, before, after');
    expectError(move({ toWorkspace: 'nope' }), 'not_found');
    expectError(move({ toWorkspace: '' }), 'invalid_params');
    expectError(move({ toWorkspace: 5 }), 'invalid_params');
    expect(model.exportState()).toEqual(before);
    expect(events).toEqual([]);
  });

  it('the own workspace: nothing without a place, the move among siblings with one', () => {
    const { model, events, a, add } = setup();
    const p = add(a, 'p');
    const p1 = add(a, 'p1', { parent: p });
    const p2 = add(a, 'p2', { parent: p });
    const q = add(a, 'q');
    events.length = 0;
    expect(model.moveSession({ session: p1, toWorkspace: 'A' })).toMatchObject({ id: p1, parent: p, position: 2 });
    expect(events).toEqual([]);
    expect(model.moveSession({ session: p1, toWorkspace: a, after: p2 })).toMatchObject({ parent: p, position: 3 });
    expect(tree(model, a)).toEqual(['p', 'p2<p', 'p1<p', 'q']);
    expect(brief(events)).toEqual(['workspace.updated A']);
    expectError(() => model.moveSession({ session: p1, toWorkspace: a, after: q }), 'invalid_params');
    expectError(() => model.moveSession({ session: p1, toWorkspace: a, to: 1, after: p2 }), 'invalid_params');
  });
});

describe('what moves along', () => {
  it('takes the descendants with their tree, order and folds, and unfolds the old parent left without children', () => {
    const { model, a, b, add } = setup();
    const p = add(a, 'p');
    const s = add(a, 's', { parent: p });
    const s1 = add(a, 's1', { parent: s });
    add(a, 's11', { parent: s1 });
    add(a, 's2', { parent: s });
    add(a, 'q');
    add(b, 'x');
    model.foldSession({ session: p, folded: true });
    model.foldSession({ session: s1, folded: true });
    model.moveSession({ session: s, toWorkspace: b, to: 1 });
    expect(tree(model, a)).toEqual(['p', 'q']);
    expect(tree(model, b)).toEqual(['s', 's1<s', 's11<s1', 's2<s', 'x']);
    expect(model.listSessions({ workspace: b }).every((m) => m.workspace === b)).toBe(true);
    expect(model.getSession(p)!.folded).toBe(false);
    expect(model.getSession(s1)!.folded).toBe(true);
  });

  it('leaves a folded parent folded when it keeps other children', () => {
    const { model, a, b, add } = setup();
    const p = add(a, 'p');
    const s = add(a, 's', { parent: p });
    add(a, 'other', { parent: p });
    model.foldSession({ session: p, folded: true });
    model.moveSession({ session: s, toWorkspace: b });
    expect(model.getSession(p)!.folded).toBe(true);
    expect(tree(model, a)).toEqual(['p', 'other<p']);
  });

  it('keeps ID, cwd, owner, lock, status, bar, viewer, title and the Claude id and line', () => {
    const { model, a, b, add } = setup();
    const boss = add(a, 'boss');
    const s = add(a, 's', { parent: boss, owner: boss, cwd: '/somewhere' });
    model.setStatus({ session: s, state: 'working', msg: 'busy' });
    model.setBar({ session: s, items: [{ type: 'text', text: 'Max' }], memo: { k: 1 } });
    model.openViewer({ session: s, kind: 'markdown', target: '/plan.md' });
    model.setTitle(s, 'vim');
    model.setRestoreLine(s, { line: 'claude', cwd: '/somewhere' });
    model.setClaudeSession(s, '11111111-2222-4333-8444-555555555555');
    const before = model.getSession(s)!;
    expect(before).toMatchObject({ owner: boss, userInput: 'locked' });
    model.moveSession({ session: s, toWorkspace: b });
    expect(model.getSession(s)).toEqual({ ...before, workspace: b, parent: null });
    expect(model.getReported(s)).toBe('working');
    expect(model.getBar({ session: s }).memo).toEqual({ k: 1 });
    expect(model.restoreLineOf(s)).toEqual({ line: 'claude', cwd: '/somewhere' });
    expect(model.claudeSessionOf(s)).toBe('11111111-2222-4333-8444-555555555555');
  });

  it('gives a taken name the first free suffix, also for descendants, avoiding the names that move along', () => {
    const { model, a, b, add } = setup();
    const s = add(a, 'shell');
    add(a, 'shell-2', { parent: s });
    add(a, 'free', { parent: s });
    add(a, 'worker', { parent: s });
    add(b, 'shell');
    add(b, 'worker');
    add(b, 'worker-2');
    expect(model.moveSession({ session: s, toWorkspace: b }).name).toBe('shell-3');
    expect(tree(model, b)).toEqual(['shell', 'worker', 'worker-2', 'shell-3', 'shell-2<shell-3', 'free<shell-3', 'worker-3<shell-3']);
  });
});

describe('splits', () => {
  it('a split whose sessions all move goes along with its ID and widths', () => {
    const { model, events, a, b, add } = setup();
    const s = add(a, 's');
    const s1 = add(a, 's1', { parent: s, splitOf: s });
    const s2 = add(a, 's2', { parent: s, splitOf: s1 });
    add(b, 'x', { splitOf: add(b, 'w') });
    const split = model.getWorkspace(a)!.splits[0]!;
    model.resizeSplit({ split: split.id, sizes: [2, 1, 1] });
    events.length = 0;
    model.moveSession({ session: s, toWorkspace: b });
    expect(model.getWorkspace(a)!.splits).toEqual([]);
    expect(model.getWorkspace(b)!.splits).toHaveLength(2);
    expect(model.getWorkspace(b)!.splits[1]).toEqual({ id: split.id, sessions: [s, s1, s2], sizes: [0.5, 0.25, 0.25] });
    expect(model.getSession(s2)).toMatchObject({ split: split.id, splitPlace: 3 });
    expect(brief(events)).toEqual(['workspace.updated B', 'session.updated s', 'session.updated s1', 'session.updated s2', 'workspace.updated A']);
  });

  it('otherwise every moved session leaves its split: the others share its width', () => {
    const { model, a, b, add } = setup();
    const l = add(a, 'l');
    const s = add(a, 's', { splitOf: l });
    const r = add(a, 'r', { splitOf: s });
    const split = model.getWorkspace(a)!.splits[0]!;
    model.resizeSplit({ split: split.id, sizes: [1, 2, 1] });
    model.moveSession({ session: s, toWorkspace: b });
    expect(model.getWorkspace(a)!.splits).toEqual([{ id: split.id, sessions: [l, r], sizes: [0.5, 0.5] }]);
    expect(model.getWorkspace(b)!.splits).toEqual([]);
    expect(model.getSession(s)).toMatchObject({ split: null, splitPlace: null });
    expect(model.getSession(r)).toMatchObject({ split: split.id, splitPlace: 2 });
  });

  it('a split left with one session ends, also when two of its three sessions move', () => {
    const { model, a, b, add } = setup();
    const s = add(a, 's');
    const s1 = add(a, 's1', { parent: s, splitOf: s });
    const stays = add(a, 'stays', { top: true, splitOf: s1 });
    const split = model.getWorkspace(a)!.splits[0]!;
    expect(split.sessions).toEqual([s, s1, stays]);
    model.moveSession({ session: s, toWorkspace: b });
    expect(model.getWorkspace(a)!.splits).toEqual([]);
    expect(model.getWorkspace(b)!.splits).toEqual([]);
    for (const id of [s, s1, stays]) expect(model.getSession(id)).toMatchObject({ split: null, splitPlace: null });
    expect(model.isIdTaken(split.id)).toBe(true);
  });
});

describe('events', () => {
  it('sends the target, the block in tree order, each other changed session once, then the old workspace', () => {
    const { model, events, a, b, add } = setup();
    const p = add(a, 'p');
    const s = add(a, 's', { parent: p });
    add(a, 's1', { parent: s });
    // The folded parent is in the split too: it changes twice, and is sent once.
    model.joinSession({ session: s, splitOf: p });
    model.foldSession({ session: p, folded: true });
    events.length = 0;
    model.moveSession({ session: s, toWorkspace: b });
    expect(brief(events)).toEqual(['workspace.updated B', 'session.updated s', 'session.updated s1', 'session.updated p', 'workspace.updated A']);
    expect(events[0]!.data).toMatchObject({ sessions: model.getWorkspace(b)!.sessions });
    expect(events[1]!.data).toMatchObject({ workspace: b, parent: null, split: null });
    expect(events[3]!.data).toMatchObject({ folded: false, split: null });
    expect(events[4]!.data).toMatchObject({ sessions: [p], splits: [] });
  });

  it('an ID given with a workspace it has left names the current one', () => {
    const { model, a, b, add } = setup();
    const s = add(a, 's');
    model.moveSession({ session: s, toWorkspace: b });
    expectError(() => model.resolveSession({ session: s, workspace: 'A' }), 'not_found', `Session ${s} is not in workspace A: it is in B (${b})`);
    expect(model.resolveSession({ session: s, workspace: 'B' }).id).toBe(s);
  });
});

describe('save and load', () => {
  it('keeps the workspace, the place, the tree and the split', () => {
    const { model, a, b, add } = setup();
    const s = add(a, 's');
    const s1 = add(a, 's1', { parent: s, splitOf: s });
    add(a, 'rest');
    add(b, 'x');
    model.moveSession({ session: s, toWorkspace: b, to: 1 });
    const next = restarted(model);
    expect(next.exportState()).toEqual(model.exportState());
    expect(tree(next, a)).toEqual(['rest']);
    expect(tree(next, b)).toEqual(['s', 's1<s', 'x']);
    expect(next.getSession(s1)).toMatchObject({ workspace: b, splitPlace: 2 });
  });
});

describe('closed sessions', () => {
  it('a session closed after its move reopens in the new workspace at its place', () => {
    const { model, a, b, add } = setup();
    const s = add(a, 's');
    add(b, 'x');
    add(b, 'y');
    model.moveSession({ session: s, toWorkspace: b, to: 2 });
    model.closeSession({ session: s });
    expect(model.reopenSession({ session: s })).toMatchObject({ id: s, workspace: b });
    expect(tree(model, b)).toEqual(['x', 's', 'y']);
  });

  /** `s` with helpers closed under it: `h` with its child `h1`, and `g` whose child `g1` closed before it. */
  function withClosedHelpers() {
    const kit = setup();
    const { model, a, b, add } = kit;
    const s = add(a, 's');
    const h = add(a, 'h', { parent: s });
    const h1 = add(a, 'h1', { parent: h });
    const g = add(a, 'g', { parent: s });
    const g1 = add(a, 'g1', { parent: g });
    const other = add(a, 'other');
    model.closeSession({ session: g1 });
    model.closeSession({ session: g });
    model.closeSession({ session: h, withHelpers: true });
    model.closeSession({ session: other });
    model.moveSession({ session: s, toWorkspace: b });
    return { ...kit, s, h, h1, g, g1, other };
  }

  it('closed helpers go with their moved parent: every session of their entries, other closes stay', () => {
    const { model, a, b, h, h1, g, g1, other } = withClosedHelpers();
    const where = new Map<SessionId, string>();
    for (const entry of restarted(model).exportState().closed!) for (const c of entry.sessions) where.set(c.id, c.workspace);
    expect(where).toEqual(new Map([[other, a], [h, b], [h1, b], [g, b], [g1, b]]));
    model.reopenSession({ session: h });
    model.reopenSession({ session: g });
    model.reopenSession({ session: g1 });
    model.reopenSession({ session: other });
    expect(tree(model, b)).toEqual(['s', 'h<s', 'h1<h', 'g<s', 'g1<g']);
    expect(tree(model, a)).toEqual(['other']);
  });

  it('they outlive the old workspace, also after a save and load', () => {
    const { model, a, b, h, h1, g, g1, other, dropped } = withClosedHelpers();
    model.closeWorkspace({ workspace: a });
    expect(dropped).toEqual([[other]]);
    const next = restarted(model);
    expectError(() => next.reopenSession({ session: other }), 'not_found');
    for (const id of [h, g, g1]) next.reopenSession({ session: id });
    expect(next.getSession(h1)).toMatchObject({ workspace: b, parent: h });
    expect(tree(next, b)).toEqual(['s', 'h<s', 'h1<h', 'g<s', 'g1<g']);
  });

  it('a helper that moved up and then to another workspace stays there when its parent reopens', () => {
    const { model, a, b, add } = setup();
    const p = add(a, 'p');
    const c1 = add(a, 'c1', { parent: p });
    const c2 = add(a, 'c2', { parent: p });
    model.closeSession({ session: p });
    model.moveSession({ session: c1, toWorkspace: b });
    const back: Session = model.reopenSession({ session: p });
    expect(back.workspace).toBe(a);
    expect(tree(model, a)).toEqual(['p', 'c2<p']);
    expect(tree(model, b)).toEqual(['c1']);
    expect(model.getSession(c2)!.parent).toBe(p);
  });
});
