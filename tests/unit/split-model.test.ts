// Splits in the Model: `createSession` with `splitOf` / `after`, `unsplitSession`, `joinSession`, `resizeSplit`,
// sessions leaving their split when they close, the derived `split` / `splitPlace` fields and the
// events every change sends; export and load; the dispatch over `startCore` and a restart.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import { Model } from '../../src/core/model';
import { normalizeSizes } from '../../src/core/types';
import { parseSavedState } from '../../src/core/persistence';
import { MindalError, type ErrorCode, type EventMessage, type Session, type Split, type Workspace } from '../../src/core/protocol';
import type { Disposable, PtyBackend, PtyExit, PtyProcess } from '../../src/core/pty-backend';

function setup() {
  const model = new Model({ defaultCwd: '/home/u', now: () => 1000 });
  const events: EventMessage[] = [];
  model.subscribe((e) => events.push(e));
  const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
  const session = (name: string, extra: Record<string, unknown> = {}): Session => model.createSession({ workspace: ws.id, name, ...extra });
  /** The workspace's splits as `name name|…` with their sizes rounded to 3 places. */
  const splits = () =>
    model.getWorkspace(ws.id)!.splits.map((sp) => ({
      sessions: sp.sessions.map((id) => model.getSession(id)!.name),
      sizes: sp.sizes.map((x) => Math.round(x * 1000) / 1000),
    }));
  /** Each session's `name:split place` (`-` when in none). */
  const places = () =>
    model
      .listSessions()
      .map((s) => `${s.name}:${s.splitPlace ?? '-'}`)
      .join(' ');
  /** The events since the last call, as `event name` (`workspace.updated` without a name). */
  const sent = () => {
    const out = events.map((e) => (e.event.startsWith('workspace') ? e.event : `${e.event} ${(e.data as Session).name}`));
    events.length = 0;
    return out;
  };
  return { model, events, ws, session, splits, places, sent };
}

function expectError(fn: () => unknown, code: ErrorCode, message?: RegExp): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(MindalError);
    expect((err as MindalError).code).toBe(code);
    if (message) expect((err as MindalError).message).toMatch(message);
    return;
  }
  throw new Error(`expected a ${code} error`);
}

describe('normalizeSizes', () => {
  it('makes fractions summing to 1, refusing empty, non-positive and non-finite values', () => {
    expect(normalizeSizes([1, 3])).toEqual([0.25, 0.75]);
    expect(normalizeSizes([1e308, 1e308])).toEqual([0.5, 0.5]);
    expect(normalizeSizes([])).toBeNull();
    expect(normalizeSizes([1, 0])).toBeNull();
    expect(normalizeSizes([1, -1])).toBeNull();
    expect(normalizeSizes([1, Number.NaN])).toBeNull();
    expect(normalizeSizes([1, Infinity])).toBeNull();
    expect(normalizeSizes([1, '1'])).toBeNull();
    // One that would round down to 0 next to a huge one.
    expect(normalizeSizes([5e-324, 1e308])).toBeNull();
  });
});

describe('createSession with splitOf', () => {
  it('makes a split of two with equal widths, then inserts right after the given session', () => {
    const { model, session, splits, places, sent } = setup();
    const a = session('a');
    session('b');
    sent();
    const c = session('c', { splitOf: a.id });
    expect(c).toMatchObject({ split: expect.stringMatching(/^sp_[0-9a-z]+$/), splitPlace: 2 });
    expect(splits()).toEqual([{ sessions: ['a', 'c'], sizes: [0.5, 0.5] }]);
    // Placed right after a, as the window's split of a.
    expect(places()).toBe('a:1 c:2 b:-');
    // The new session's event carries its split; the other changed member gets session.updated.
    expect(sent()).toEqual(['session.created c', 'session.updated a', 'workspace.updated']);

    const d = session('d', { splitOf: 'a' }); // by name
    expect(d.split).toBe(c.split);
    expect(splits()).toEqual([{ sessions: ['a', 'd', 'c'], sizes: [0.333, 0.333, 0.333] }]);
    expect(places()).toBe('a:1 d:2 c:3 b:-');
    // a keeps its place; c moved from 2 to 3.
    expect(sent()).toEqual(['session.created d', 'session.updated c', 'workspace.updated']);
    const e = session('e', { splitOf: c.id });
    expect(splits()[0]!.sessions).toEqual(['a', 'd', 'c', 'e']);
    expect(model.getSession(e.id)!.splitPlace).toBe(4);
    expect(sent()).toEqual(['session.created e', 'workspace.updated']);
  });

  it('splitOf alone places a top-level session as the window does: right after its block, owned by the user', () => {
    const { model, ws, session } = setup();
    const a = session('a');
    const a1 = session('a1', { parent: a.id });
    session('b');
    // An owner param (the calling agent) is ignored.
    const c = session('c', { splitOf: a.id, owner: a1.id });
    expect(c).toMatchObject({ parent: null, owner: 'user', userInput: 'unlocked', splitPlace: 2 });
    expect(model.getWorkspace(ws.id)!.sessions.map((id) => model.getSession(id)!.name)).toEqual(['a', 'a1', 'c', 'b']);
    // The same without an owner param.
    const d = session('d', { splitOf: 'b' });
    expect(d).toMatchObject({ parent: null, owner: 'user', userInput: 'unlocked' });
    expect(model.getWorkspace(ws.id)!.sessions.map((id) => model.getSession(id)!.name)).toEqual(['a', 'a1', 'c', 'b', 'd']);
  });

  it("splitOf alone on a child: the child's parent, right after the child's block, owned by that parent and locked", () => {
    const { model, ws, session } = setup();
    const lead = session('lead');
    const w = session('w', { parent: lead.id, owner: lead.id });
    session('wx', { parent: w.id, owner: w.id });
    session('w2', { parent: lead.id });
    session('b');
    const order = () => model.getWorkspace(ws.id)!.sessions.map((id) => model.getSession(id)!.name);
    for (const owner of [w.id, undefined, 'user']) {
      const n = session(`n-${owner ?? 'none'}`, { splitOf: w.id, ...(owner === undefined ? {} : { owner }) });
      expect(n).toMatchObject({ parent: lead.id, owner: lead.id, userInput: 'locked' });
    }
    // Each lands right after w's block (w, wx): the later ones before the earlier ones.
    expect(order()).toEqual(['lead', 'w', 'wx', 'n-user', 'n-none', `n-${w.id}`, 'w2', 'b']);
    expect(model.getSession(w.id)!.splitPlace).toBe(1);
  });

  it('splitOf with parent or top places and owns the session as those say', () => {
    const { model, ws, session, splits } = setup();
    const a = session('a');
    const a1 = session('a1', { parent: a.id });
    session('b');
    const p = session('p', { splitOf: a.id, parent: a.id, owner: a1.id });
    expect(p).toMatchObject({ parent: a.id, owner: a1.id, userInput: 'locked' });
    const t = session('t', { splitOf: a.id, top: true, owner: a1.id });
    expect(t).toMatchObject({ parent: null, owner: a1.id, userInput: 'locked' });
    const u = session('u', { splitOf: a.id, top: true });
    expect(u).toMatchObject({ parent: null, owner: 'user', userInput: 'unlocked' });
    expect(model.getWorkspace(ws.id)!.sessions.map((id) => model.getSession(id)!.name)).toEqual(['a', 'a1', 'p', 'b', 't', 'u']);
    expect(splits()).toEqual([{ sessions: ['a', 'u', 't', 'p'], sizes: [0.25, 0.25, 0.25, 0.25] }]);
  });

  it('refuses a session of another workspace, an unknown one, and a bad value', () => {
    const { model, ws, session } = setup();
    session('a');
    model.createWorkspace({ name: 'other' });
    const foreign = model.createSession({ workspace: 'other', name: 'x' });
    expectError(() => session('c', { splitOf: foreign.id }), 'invalid_params', /another workspace/);
    expectError(() => session('c', { splitOf: 's_zzzz' }), 'not_found');
    expectError(() => session('c', { splitOf: 'nope' }), 'not_found');
    expectError(() => session('c', { splitOf: 5 }), 'invalid_params');
    // Nothing was created.
    expect(model.listSessions({ workspace: ws.id }).map((s) => s.name)).toEqual(['a']);
    expect(model.getWorkspace(ws.id)!.splits).toEqual([]);
  });
});

describe('createSession with after', () => {
  it("takes the session's parent and goes right after its block", () => {
    const { model, ws, session } = setup();
    const a = session('a');
    const a1 = session('a1', { parent: a.id });
    session('a1x', { parent: a1.id });
    session('a2', { parent: a.id });
    session('b');
    const n = session('n', { after: a1.id });
    expect(n.parent).toBe(a.id);
    const order = () => model.getWorkspace(ws.id)!.sessions.map((id) => model.getSession(id)!.name);
    expect(order()).toEqual(['a', 'a1', 'a1x', 'n', 'a2', 'b']);
    const top = session('top', { after: 'a' });
    expect(top.parent).toBeNull();
    expect(order()).toEqual(['a', 'a1', 'a1x', 'n', 'a2', 'top', 'b']);
  });

  it('works with splitOf (the window splitting a session) and refuses parent, top and foreign sessions', () => {
    const { model, session, splits } = setup();
    const a = session('a');
    const child = session('child', { parent: a.id });
    const n = session('n', { after: child.id, splitOf: child.id });
    // The window's Split Session sends no owner: the user's, unlocked, also on a child.
    expect(n).toMatchObject({ parent: a.id, owner: 'user', userInput: 'unlocked', splitPlace: 2 });
    // An owner param is kept with after (the splitOf-alone rule does not fire).
    const m = session('m', { after: child.id, splitOf: child.id, owner: a.id });
    expect(m).toMatchObject({ parent: a.id, owner: a.id, userInput: 'locked' });
    expect(splits()).toEqual([{ sessions: ['child', 'm', 'n'], sizes: [0.333, 0.333, 0.333] }]);
    expectError(() => session('x', { after: a.id, parent: a.id }), 'invalid_params');
    expectError(() => session('x', { after: a.id, top: true }), 'invalid_params');
    model.createWorkspace({ name: 'other' });
    const foreign = model.createSession({ workspace: 'other', name: 'f' });
    expectError(() => session('x', { after: foreign.id }), 'invalid_params', /another workspace/);
    expectError(() => session('x', { after: 's_zzzz' }), 'not_found');
  });
});

describe('unsplitSession', () => {
  it('takes a session out: the others share its width in proportion; a split of one ends', () => {
    const { model, session, splits, places, sent } = setup();
    const a = session('a');
    const b = session('b', { splitOf: a.id });
    const c = session('c', { splitOf: b.id });
    const split = model.getSession(a.id)!.split!;
    model.resizeSplit({ split, sizes: [0.5, 0.25, 0.25] });
    sent();
    const out = model.unsplitSession({ session: b.id });
    expect(out).toMatchObject({ split: null, splitPlace: null });
    expect(splits()).toEqual([{ sessions: ['a', 'c'], sizes: [0.667, 0.333] }]);
    expect(places()).toBe('a:1 b:- c:2');
    expect(sent()).toEqual(['session.updated b', 'session.updated c', 'workspace.updated']);

    model.unsplitSession({ session: 'c', workspace: 'w' });
    expect(splits()).toEqual([]);
    expect(places()).toBe('a:- b:- c:-');
    expect(sent()).toEqual(['session.updated a', 'session.updated c', 'workspace.updated']);
    // The ended split's ID is retired, never handed out again.
    expect(model.isIdTaken(split)).toBe(true);
    expect(model.retiredIds()).toContain(split);
  });

  it('changes nothing and sends nothing for a session in no split', () => {
    const { model, session, sent } = setup();
    const a = session('a');
    sent();
    expect(model.unsplitSession({ session: a.id })).toMatchObject({ id: a.id, split: null });
    expect(sent()).toEqual([]);
    expectError(() => model.unsplitSession({ session: 's_zzzz' }), 'not_found');
  });
});

describe('joinSession', () => {
  it('makes a new split of two lone sessions with equal widths; rows stay in their order', () => {
    const { model, session, splits, places, sent } = setup();
    const a = session('a');
    session('x');
    const b = session('b');
    sent();
    const out = model.joinSession({ session: b.id, splitOf: a.id });
    expect(out).toMatchObject({ id: b.id, split: expect.stringMatching(/^sp_[0-9a-z]+$/), splitPlace: 2 });
    expect(splits()).toEqual([{ sessions: ['a', 'b'], sizes: [0.5, 0.5] }]);
    expect(model.getSession(a.id)).toMatchObject({ split: out.split, splitPlace: 1 });
    // The sidebar's order does not change: x stays between them.
    expect(places()).toBe('a:1 x:- b:2');
    expect(sent()).toEqual(['session.updated a', 'session.updated b', 'workspace.updated']);
  });

  it("goes right after the target in the target's split, with equal widths", () => {
    const { model, session, splits, places, sent } = setup();
    const a = session('a');
    const c = session('c', { splitOf: a.id });
    const b = session('b');
    model.resizeSplit({ split: c.split!, sizes: [3, 1] });
    sent();
    const out = model.joinSession({ session: b.id, splitOf: a.id });
    expect(out).toMatchObject({ split: c.split, splitPlace: 2 });
    expect(splits()).toEqual([{ sessions: ['a', 'b', 'c'], sizes: [0.333, 0.333, 0.333] }]);
    expect(places()).toBe('a:1 c:3 b:2');
    // a keeps its place: only b and c changed.
    expect(sent()).toEqual(['session.updated c', 'session.updated b', 'workspace.updated']);
  });

  it('leaves its old split first: the others share its width in proportion; two splits are never merged', () => {
    const { model, session, splits, places, sent } = setup();
    const a = session('a');
    const c = session('c', { splitOf: a.id });
    const b = session('b');
    session('d', { splitOf: b.id });
    session('e', { splitOf: 'd', workspace: 'w' });
    model.resizeSplit({ split: model.getSession(b.id)!.split!, sizes: [1, 2, 1] });
    sent();
    model.joinSession({ session: b.id, splitOf: c.id });
    expect(splits()).toEqual([
      { sessions: ['a', 'c', 'b'], sizes: [0.333, 0.333, 0.333] },
      { sessions: ['d', 'e'], sizes: [0.667, 0.333] },
    ]);
    expect(places()).toBe('a:1 c:2 b:3 d:1 e:2');
    expect(sent()).toEqual(['session.updated b', 'session.updated d', 'session.updated e', 'workspace.updated']);
  });

  it('ends an old split left with one session: its member is in none, its ID retired and never reused', () => {
    const { model, session, splits, places, sent } = setup();
    const a = session('a');
    const b = session('b');
    const d = session('d', { splitOf: b.id });
    const old = d.split!;
    sent();
    const out = model.joinSession({ session: 'b', splitOf: 'a', workspace: 'w' });
    expect(out.split).not.toBe(old);
    expect(splits()).toEqual([{ sessions: ['a', 'b'], sizes: [0.5, 0.5] }]);
    expect(places()).toBe('a:1 b:2 d:-');
    expect(model.getSession(d.id)).toMatchObject({ split: null, splitPlace: null });
    expect(sent()).toEqual(['session.updated a', 'session.updated b', 'session.updated d', 'workspace.updated']);
    expect(model.isIdTaken(old)).toBe(true);
    expect(model.retiredIds()).toContain(old);
    // Later splits get new IDs.
    expect(session('f', { splitOf: d.id }).split).not.toBe(old);
  });

  it('a session moves from its split into the lone target: a new split of the two', () => {
    const { model, session, splits, places } = setup();
    const a = session('a');
    session('b', { splitOf: a.id });
    session('c', { splitOf: 'b', workspace: 'w' });
    const x = session('x');
    model.joinSession({ session: 'b', splitOf: x.id, workspace: 'w' });
    expect(splits()).toEqual([
      { sessions: ['a', 'c'], sizes: [0.5, 0.5] },
      { sessions: ['x', 'b'], sizes: [0.5, 0.5] },
    ]);
    expect(places()).toBe('a:1 b:2 c:2 x:1');
  });

  it("changes nothing and sends nothing when the session is already in the target's split", () => {
    const { model, session, splits, sent } = setup();
    const a = session('a');
    const b = session('b', { splitOf: a.id });
    session('c', { splitOf: b.id });
    model.resizeSplit({ split: b.split!, sizes: [2, 1, 1] });
    sent();
    expect(model.joinSession({ session: 'c', splitOf: a.id, workspace: 'w' })).toMatchObject({ split: b.split, splitPlace: 3 });
    expect(splits()).toEqual([{ sessions: ['a', 'b', 'c'], sizes: [0.5, 0.25, 0.25] }]);
    expect(sent()).toEqual([]);
  });

  it('refuses the same session, a session of another workspace, unknown sessions and a missing splitOf', () => {
    const { model, session, splits, sent } = setup();
    const a = session('a');
    const b = session('b');
    const other = model.createWorkspace({ name: 'o', cwd: '/o' });
    const o = model.createSession({ workspace: other.id, name: 'o1' });
    sent();
    expectError(() => model.joinSession({ session: a.id, splitOf: a.id }), 'invalid_params', /own split/);
    expectError(() => model.joinSession({ session: 'a', splitOf: 'a', workspace: 'w' }), 'invalid_params', /own split/);
    expectError(() => model.joinSession({ session: b.id, splitOf: o.id }), 'invalid_params', new RegExp(o.id));
    expectError(() => model.joinSession({ session: o.id, splitOf: a.id }), 'invalid_params');
    // A name is looked up in the joined session's workspace only.
    expectError(() => model.joinSession({ session: b.id, splitOf: 'o1' }), 'not_found');
    expectError(() => model.joinSession({ session: b.id, splitOf: 'nope' }), 'not_found');
    expectError(() => model.joinSession({ session: 's_zzzz', splitOf: a.id }), 'not_found');
    expectError(() => model.joinSession({ session: b.id }), 'invalid_params', /splitOf/);
    expectError(() => model.joinSession({ session: b.id, splitOf: '' }), 'invalid_params', /splitOf/);
    expect(splits()).toEqual([]);
    expect(sent()).toEqual([]);
  });

  it('keeps rows, parents, owners, locks, names, statuses and folds as they are', () => {
    const { model, session, splits } = setup();
    const lead = session('lead');
    const w = session('w', { parent: lead.id, owner: lead.id });
    const lone = session('lone');
    model.foldSession({ session: lead.id, folded: true });
    model.setStatus({ session: lone.id, state: 'working', msg: 'busy' });
    const before = model.listSessions().map(({ split: _s, splitPlace: _p, ...rest }) => rest);
    // A child of a folded session and a top-level one join each other.
    model.joinSession({ session: lone.id, splitOf: w.id });
    expect(splits()).toEqual([{ sessions: ['w', 'lone'], sizes: [0.5, 0.5] }]);
    expect(model.listSessions().map(({ split: _s, splitPlace: _p, ...rest }) => rest)).toEqual(before);
    expect(model.getSession(w.id)).toMatchObject({ parent: lead.id, owner: lead.id, userInput: 'locked' });
  });

  it('is saved and loaded back', () => {
    const { model, ws, session } = setup();
    const a = session('a');
    const b = session('b');
    session('c');
    const joined = model.joinSession({ session: b.id, splitOf: a.id });
    const state = model.exportState();
    expect(state.workspaces[0]!.splits).toEqual([{ id: joined.split, sessions: [a.id, b.id], sizes: [0.5, 0.5] }]);
    const loaded = new Model({ defaultCwd: '/home/u' });
    loaded.load(parseSavedState(JSON.parse(JSON.stringify({ version: 1, ...state }))));
    expect(loaded.getWorkspace(ws.id)!.splits).toEqual(state.workspaces[0]!.splits);
    expect(loaded.listSessions().map((s) => [s.name, s.splitPlace])).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', null],
    ]);
  });
});

describe('closing sessions in a split', () => {
  it('drops a closed session from its split with proportional widths; the last but one ends it', () => {
    const { model, session, splits, places, sent } = setup();
    const a = session('a');
    const b = session('b', { splitOf: a.id });
    session('c', { splitOf: b.id });
    model.resizeSplit({ split: model.getSession(a.id)!.split!, sizes: [2, 1, 1] });
    sent();
    model.closeSession({ session: a.id });
    expect(splits()).toEqual([{ sessions: ['b', 'c'], sizes: [0.5, 0.5] }]);
    expect(places()).toBe('b:1 c:2');
    expect(sent()).toEqual(['session.closed a', 'session.updated b', 'session.updated c', 'workspace.updated']);
    model.closeSession({ session: b.id });
    expect(splits()).toEqual([]);
    expect(places()).toBe('c:-');
    expect(sent()).toEqual(['session.closed b', 'session.updated c', 'workspace.updated']);
  });

  it('sends one session.updated for a child that is reparented and leaves its split', () => {
    const { model, events, session, sent } = setup();
    const p = session('p');
    const x = session('x', { parent: p.id, splitOf: p.id });
    sent();
    model.closeSession({ session: p.id });
    const updates = events.filter((e) => e.event === 'session.updated');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.data).toMatchObject({ id: x.id, parent: null, split: null, splitPlace: null });
    expect(sent()).toEqual(['session.closed p', 'session.updated x', 'workspace.updated']);
  });

  it('sends one session.updated for a folded parent that is unfolded and changes place', () => {
    const { model, events, session, places, sent } = setup();
    const x = session('x');
    const q = session('q', { splitOf: x.id });
    const c = session('c', { parent: q.id, splitOf: x.id });
    model.foldSession({ session: q.id, folded: true });
    expect(places()).toBe('x:1 q:3 c:2');
    sent();
    model.closeSession({ session: c.id });
    expect(places()).toBe('x:1 q:2');
    const updates = events.filter((e) => e.event === 'session.updated');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.data).toMatchObject({ id: q.id, folded: false, splitPlace: 2 });
    expect(sent()).toEqual(['session.closed c', 'session.updated q', 'workspace.updated']);
  });

  it('withHelpers ends a split made only of subtree sessions; a mixed split keeps its other panes', () => {
    const { model, session, splits, places, sent } = setup();
    const x = session('x');
    const p = session('p');
    const c = session('c', { parent: p.id });
    const g = session('g', { parent: c.id, splitOf: c.id });
    // A mixed split: x, y (top-level) and h, a helper of p.
    const y = session('y', { splitOf: x.id });
    const h = session('h', { parent: p.id, splitOf: y.id });
    model.resizeSplit({ split: model.getSession(x.id)!.split!, sizes: [2, 1, 1] });
    expect(splits()).toEqual([
      { sessions: ['c', 'g'], sizes: [0.5, 0.5] },
      { sessions: ['x', 'y', 'h'], sizes: [0.5, 0.25, 0.25] },
    ]);
    const ended = model.getSession(c.id)!.split!;
    sent();
    model.closeSession({ session: p.id, withHelpers: true });
    expect(splits()).toEqual([{ sessions: ['x', 'y'], sizes: [0.667, 0.333] }]);
    expect(places()).toBe('x:1 y:2');
    // Every closed session first (last row first, p last), then the survivors whose places changed.
    expect(sent()).toEqual(['session.closed h', 'session.closed g', 'session.closed c', 'session.closed p', 'workspace.updated']);
    expect(model.listSessions().map((s) => s.name)).toEqual(['x', 'y']);
    expect(model.isIdTaken(ended)).toBe(true);
    expect(model.isIdTaken(g.id) && model.isIdTaken(h.id)).toBe(true);
  });

  it('withHelpers sends session.updated for a survivor whose split place changed', () => {
    const { model, session, places, sent } = setup();
    const p = session('p');
    const c = session('c', { parent: p.id });
    const x = session('x');
    // c's split: c (a helper of p), y and z (top-level, outside the subtree).
    session('y', { splitOf: c.id, top: true });
    session('z', { splitOf: c.id, after: x.id });
    expect(places()).toBe('p:- c:1 x:- z:2 y:3');
    sent();
    model.closeSession({ session: p.id, withHelpers: true });
    expect(places()).toBe('x:- z:1 y:2');
    expect(sent()).toEqual(['session.closed c', 'session.closed p', 'session.updated z', 'session.updated y', 'workspace.updated']);
  });

  it('a closing workspace takes its splits with it and retires their IDs', () => {
    const { model, ws, session, sent } = setup();
    const a = session('a');
    const b = session('b', { splitOf: a.id });
    sent();
    model.closeWorkspace({ workspace: ws.id });
    expect(sent()).toEqual(['session.closed a', 'session.closed b', 'workspace.closed']);
    expect(model.retiredIds()).toContain(b.split);
  });
});

describe('resizeSplit', () => {
  it('normalises the widths and sends workspace.updated when they changed', () => {
    const { model, ws, session, splits, sent } = setup();
    const a = session('a');
    session('b', { splitOf: a.id });
    const split = model.getSession(a.id)!.split!;
    sent();
    expect(model.resizeSplit({ split, sizes: [3, 1] })).toEqual({ id: split, sessions: model.getWorkspace(ws.id)!.splits[0]!.sessions, sizes: [0.75, 0.25] });
    expect(splits()[0]!.sizes).toEqual([0.75, 0.25]);
    expect(sent()).toEqual(['workspace.updated']);
    model.resizeSplit({ split, sizes: [0.75, 0.25] });
    expect(sent()).toEqual([]);
  });

  it('refuses an unknown split and widths of the wrong length or not above 0', () => {
    const { model, session } = setup();
    const a = session('a');
    session('b', { splitOf: a.id });
    const split = model.getSession(a.id)!.split!;
    expectError(() => model.resizeSplit({ split: 'sp_zzzz', sizes: [1, 1] }), 'not_found');
    expectError(() => model.resizeSplit({ sizes: [1, 1] }), 'invalid_params');
    expectError(() => model.resizeSplit({ split, sizes: [1] }), 'invalid_params');
    expectError(() => model.resizeSplit({ split, sizes: [1, 0] }), 'invalid_params');
    expectError(() => model.resizeSplit({ split, sizes: [1, -2] }), 'invalid_params');
    expectError(() => model.resizeSplit({ split, sizes: 'wide' }), 'invalid_params');
    expect(model.getSession(a.id)!.split).toBe(split);
  });
});

describe('splits and session moves', () => {
  it('moving sidebar rows never reorders panes', () => {
    const { model, session, splits } = setup();
    const a = session('a');
    session('b', { splitOf: a.id });
    model.moveSession({ session: 'b', workspace: 'w', to: 1 });
    expect(model.listSessions().map((s) => s.name)).toEqual(['b', 'a']);
    expect(splits()[0]!.sessions).toEqual(['a', 'b']);
  });
});

describe('splits in the saved state', () => {
  it('exports splits with the workspace and without the derived session fields; loads them back', () => {
    const { model, ws, session } = setup();
    const a = session('a');
    const b = session('b', { splitOf: a.id });
    const c = session('c');
    const d = session('d', { splitOf: c.id });
    model.resizeSplit({ split: b.split!, sizes: [1, 3] });
    model.unsplitSession({ session: d.id }); // ends c's split: its ID is retired
    const state = model.exportState();
    expect(state.workspaces[0]!.splits).toEqual([{ id: b.split, sessions: [a.id, b.id], sizes: [0.25, 0.75] }]);
    for (const s of state.sessions) {
      expect(s).not.toHaveProperty('split');
      expect(s).not.toHaveProperty('splitPlace');
    }
    // Ended split IDs are kept apart from the workspace and session IDs.
    expect(state.retiredSplitIds).toEqual([d.split]);
    expect(state.retiredIds.every((id) => !id.startsWith('sp_'))).toBe(true);

    const loaded = new Model({ defaultCwd: '/home/u' });
    loaded.load(parseSavedState(JSON.parse(JSON.stringify({ version: 1, ...state }))));
    expect(loaded.getWorkspace(ws.id)!.splits).toEqual(state.workspaces[0]!.splits);
    expect(loaded.listSessions().map((s) => [s.name, s.split, s.splitPlace])).toEqual([
      ['a', b.split, 1],
      ['b', b.split, 2],
      ['c', null, null],
      ['d', null, null],
    ]);
    expect(loaded.isIdTaken(d.split!)).toBe(true);
    expect(loaded.exportState()).toEqual(state);
  });

  it('exports no retiredSplitIds when no split has ended', () => {
    const { model, session } = setup();
    session('a');
    expect(Object.keys(model.exportState()).sort()).toEqual(['retiredIds', 'sessions', 'workspaces']);
  });
});

// ---------------------------------------------------------------------------------------------
// Over a core with a fake PTY backend: the dispatch and a restart on the same data folder.

class FakePty implements PtyProcess {
  readonly pid = 4242;
  private exitListeners: Array<(e: PtyExit) => void> = [];
  write(): void {}
  resize(): void {}
  onData(): Disposable {
    return { dispose: () => {} };
  }
  onExit(listener: (exit: PtyExit) => void): Disposable {
    this.exitListeners.push(listener);
    return { dispose: () => {} };
  }
  kill(): void {
    for (const l of this.exitListeners.splice(0)) l({ exitCode: 0 });
  }
  async foreground(): Promise<string | null | undefined> {
    return null;
  }
}

const fakeBackend: PtyBackend = { spawn: () => new FakePty() };
const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function startIn(root: string): Promise<Core> {
  const core = await startCore({
    dataDir: join(root, 'data'),
    home: join(root, 'home'),
    backend: fakeBackend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  return core;
}

describe('splits over the core', () => {
  it('session.create with splitOf and after, split.resize and session.unsplit; splits survive a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mindal-split-'));
    roots.push(root);
    mkdirSync(join(root, 'home'));
    const core = await startIn(root);
    const ws = (await core.dispatch('workspace.create', { name: 'sp', cwd: tmpdir() })) as Workspace;
    const a = (await core.dispatch('session.create', { workspace: ws.id, name: 'a' })) as Session;
    const b = (await core.dispatch('session.create', { workspace: ws.id, name: 'b', splitOf: a.id })) as Session;
    const c = (await core.dispatch('session.create', { workspace: ws.id, name: 'c', splitOf: 'a', after: a.id })) as Session;
    const d = (await core.dispatch('session.create', { workspace: ws.id, name: 'd' })) as Session;
    expect([b.splitPlace, c.splitPlace]).toEqual([2, 2]); // each as it was created
    expect(((await core.dispatch('session.get', { session: b.id })) as Session).splitPlace).toBe(3);
    const split = b.split!;
    const resized = (await core.dispatch('split.resize', { split, sizes: [2, 1, 1] })) as Split;
    expect(resized).toEqual({ id: split, sessions: [a.id, c.id, b.id], sizes: [0.5, 0.25, 0.25] });
    await expect(core.dispatch('split.resize', { split, sizes: [1, 1] })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await core.dispatch('session.unsplit', { session: 'c', workspace: 'sp' })).toMatchObject({ id: c.id, split: null });
    expect(await core.dispatch('session.unsplit', { session: d.id })).toMatchObject({ id: d.id, split: null });
    const listed = (await core.dispatch('session.list', { workspace: ws.id })) as Session[];
    expect(listed.map((s) => [s.name, s.split, s.splitPlace])).toEqual([
      ['a', split, 1],
      ['c', null, null],
      ['b', split, 2],
      ['d', null, null],
    ]);
    const kept = (await core.dispatch('workspace.list', {})) as Workspace[];
    expect(kept.find((w) => w.id === ws.id)!.splits).toEqual([{ id: split, sessions: [a.id, b.id], sizes: [2 / 3, 1 / 3] }]);

    await core.shutdown();
    cores.splice(cores.indexOf(core), 1);
    const again = await startIn(root);
    const restored = (await again.dispatch('workspace.list', {})) as Workspace[];
    expect(restored.find((w) => w.id === ws.id)!.splits).toEqual([{ id: split, sessions: [a.id, b.id], sizes: [2 / 3, 1 / 3] }]);
    expect(((await again.dispatch('session.get', { session: b.id })) as Session).splitPlace).toBe(2);
  });

  it('session.join joins open sessions; the joined split survives a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mindal-join-'));
    roots.push(root);
    mkdirSync(join(root, 'home'));
    const core = await startIn(root);
    const ws = (await core.dispatch('workspace.create', { name: 'jn', cwd: tmpdir() })) as Workspace;
    const a = (await core.dispatch('session.create', { workspace: ws.id, name: 'a' })) as Session;
    const b = (await core.dispatch('session.create', { workspace: ws.id, name: 'b' })) as Session;
    const c = (await core.dispatch('session.create', { workspace: ws.id, name: 'c' })) as Session;
    const ab = (await core.dispatch('session.join', { session: b.id, splitOf: a.id })) as Session;
    expect(ab).toMatchObject({ id: b.id, splitPlace: 2 });
    expect(await core.dispatch('session.join', { session: 'c', splitOf: 'a', workspace: 'jn' })).toMatchObject({ id: c.id, split: ab.split, splitPlace: 2 });
    await expect(core.dispatch('session.join', { session: a.id, splitOf: a.id })).rejects.toMatchObject({ code: 'invalid_params' });
    const expected = [{ id: ab.split, sessions: [a.id, c.id, b.id], sizes: [1 / 3, 1 / 3, 1 / 3] }];
    expect(((await core.dispatch('workspace.list', {})) as Workspace[]).find((w) => w.id === ws.id)!.splits).toEqual(expected);

    await core.shutdown();
    cores.splice(cores.indexOf(core), 1);
    const again = await startIn(root);
    expect(((await again.dispatch('workspace.list', {})) as Workspace[]).find((w) => w.id === ws.id)!.splits).toEqual(expected);
    expect(((await again.dispatch('session.get', { session: b.id })) as Session).splitPlace).toBe(3);
  });
});
