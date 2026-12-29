import { describe, expect, it } from 'vitest';
import { Model, nextStatusMsg, programName, treeOrder } from '../../src/core/model';
import { parseSavedState } from '../../src/core/persistence';
import { MindalError, type EventMessage, type ErrorCode } from '../../src/core/protocol';

const HOME = '/home/u';

function setup() {
  let clock = 1000;
  const model = new Model({ defaultCwd: HOME, now: () => clock });
  const events: EventMessage[] = [];
  model.subscribe((e) => events.push(e));
  return {
    model,
    events,
    tick: () => (clock += 1),
    names: () => events.map((e) => e.event),
  };
}

function expectError(fn: () => unknown, code: ErrorCode): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(MindalError);
    expect((err as MindalError).code).toBe(code);
    return;
  }
  throw new Error(`expected a ${code} error`);
}

describe('workspaces', () => {
  it('creates with the caller cwd or the default, lists, renames and closes', () => {
    const { model, events, names } = setup();
    const a = model.createWorkspace({ name: 'mindal', cwd: '/p/mindal' });
    const b = model.createWorkspace({ name: ' demo ' });
    expect(a).toEqual({ id: a.id, name: 'mindal', cwd: '/p/mindal', sessions: [], splits: [] });
    expect(a.id).toMatch(/^ws_/);
    expect(b.name).toBe('demo');
    expect(b.cwd).toBe(HOME);
    expect(model.listWorkspaces().map((w) => w.id)).toEqual([a.id, b.id]);

    expect(model.renameWorkspace({ workspace: 'demo', name: 'other' }).name).toBe('other');
    expect(events.at(-1)).toEqual({ event: 'workspace.updated', data: { ...b, name: 'other' } });

    model.closeWorkspace({ workspace: a.id });
    expect(model.listWorkspaces().map((w) => w.id)).toEqual([b.id]);
    expect(names()).toEqual(['workspace.created', 'workspace.created', 'workspace.updated', 'workspace.closed']);
  });

  it('validates parameters', () => {
    const { model } = setup();
    expectError(() => model.createWorkspace({}), 'invalid_params');
    expectError(() => model.createWorkspace({ name: '  ' }), 'invalid_params');
    expectError(() => model.createWorkspace({ name: 5 }), 'invalid_params');
    expectError(() => model.createWorkspace({ name: 'a\nb' }), 'invalid_params');
    expectError(() => model.createWorkspace({ name: 'x', cwd: 'relative/dir' }), 'invalid_params');
    expectError(() => model.createWorkspace({ name: 'ws_ab12' }), 'invalid_params');
    expectError(() => model.createWorkspace({ name: 's_ab12' }), 'invalid_params');
    model.createWorkspace({ name: 'w' });
    expectError(() => model.renameWorkspace({ workspace: 'w', name: 'ws_ab12' }), 'invalid_params');
  });

  it('closing a workspace closes its sessions first', () => {
    const { model, events } = setup();
    const ws = model.createWorkspace({ name: 'w' });
    const s1 = model.createSession({ workspace: 'w' });
    const s2 = model.createSession({ workspace: 'w' });
    events.length = 0;
    const closed = model.closeWorkspace({ workspace: 'w' });
    expect(closed.id).toBe(ws.id);
    expect(events.map((e) => [e.event, (e.data as { id: string }).id])).toEqual([
      ['session.closed', s1.id],
      ['session.closed', s2.id],
      ['workspace.closed', ws.id],
    ]);
    // `workspace.closed` and the result carry the workspace as it was, with its sessions.
    expect(closed.sessions).toEqual([s1.id, s2.id]);
    expect(events.at(-1)!.data).toEqual(closed);
    expect(model.listSessions()).toEqual([]);
    expect(model.getSession(s1.id)).toBeUndefined();
  });

  it('never reuses an ID present in the state, including closed ones', () => {
    const model = new Model({ retiredIds: ['ws_old1'] });
    const ws = model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: ws.id });
    model.closeSession({ session: s.id });
    model.closeWorkspace({ workspace: ws.id });
    expect(model.isIdTaken('ws_old1')).toBe(true);
    expect(model.isIdTaken(ws.id)).toBe(true);
    expect(model.isIdTaken(s.id)).toBe(true);
    expect(model.retiredIds().sort()).toEqual(['ws_old1', ws.id, s.id].sort());
  });
});

describe('events', () => {
  it('a throwing listener does not break the operation or the other listeners', () => {
    const errors: [unknown, string][] = [];
    const model = new Model({ defaultCwd: HOME, onListenerError: (err, message) => errors.push([err, message.event]) });
    const failure = new Error('spawn failed');
    model.subscribe((e) => {
      if (e.event === 'session.created' || e.event === 'session.closed') throw failure;
    });
    const seen: string[] = [];
    model.subscribe((e) => {
      // Checking `event` narrows `data`.
      if (e.event === 'workspace.updated') seen.push(`${e.event}:${e.data.sessions.length}`);
      else seen.push(e.event);
    });
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    model.createSession({ workspace: 'w' });
    expect(model.getSession(s.id)).toBeDefined();
    model.closeWorkspace({ workspace: 'w' });
    expect(model.listWorkspaces()).toEqual([]);
    expect(model.listSessions()).toEqual([]);
    expect(seen).toEqual([
      'workspace.created',
      'session.created',
      'workspace.updated:1',
      'session.created',
      'workspace.updated:2',
      'session.closed',
      'session.closed',
      'workspace.closed',
    ]);
    expect(errors).toEqual([
      [failure, 'session.created'],
      [failure, 'session.created'],
      [failure, 'session.closed'],
      [failure, 'session.closed'],
    ]);
  });

  it('sends events raised by a listener after the current event has reached every listener', () => {
    const model = new Model({ defaultCwd: HOME });
    // Like the core: starting the session reports a missing cwd and a failed spawn at once.
    model.subscribe((e) => {
      if (e.event === 'session.created') {
        model.setCwd(e.data.id, HOME);
        model.setExited(e.data.id, 1);
      }
    });
    const seen: Array<[string, string, string]> = [];
    model.subscribe((e) => {
      if (e.event.startsWith('session.')) {
        const s = e.data as { cwd: string; state: string };
        seen.push([e.event, s.cwd, s.state]);
      } else seen.push([e.event, '', '']);
    });
    model.createWorkspace({ name: 'w', cwd: '/w' });
    const s = model.createSession({ workspace: 'w', cwd: '/no/such/dir' });
    expect(seen).toEqual([
      ['workspace.created', '', ''],
      ['session.created', '/no/such/dir', 'running'],
      ['session.updated', HOME, 'running'],
      ['session.exited', HOME, 'exited'],
      ['workspace.updated', '', ''],
    ]);
    expect(model.getSession(s.id)).toMatchObject({ cwd: HOME, state: 'exited' });
    // Later operations deliver their events at once again.
    model.renameSession({ session: s.id, name: 'x' });
    expect(seen.at(-1)?.[0]).toBe('session.updated');
  });

  it('unsubscribes', () => {
    const { model, events } = setup();
    const seen: string[] = [];
    const off = model.subscribe((e) => seen.push(e.event));
    model.createWorkspace({ name: 'a' });
    off();
    model.createWorkspace({ name: 'b' });
    expect(seen).toEqual(['workspace.created']);
    expect(events).toHaveLength(2);
  });
});

describe('sessions', () => {
  it('fills in the defaults', () => {
    const { model, events } = setup();
    const ws = model.createWorkspace({ name: 'w', cwd: '/p/w' });
    events.length = 0;
    const s = model.createSession({ workspace: 'w' });
    expect(s).toEqual({
      id: s.id,
      workspace: ws.id,
      name: 'shell',
      cwd: '/p/w',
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
      status: { state: 'idle', msg: null, at: 1000 },
      bar: [],
      split: null,
      splitPlace: null,
      viewer: null,
    });
    expect(s.id).toMatch(/^s_/);
    expect(events).toEqual([
      { event: 'session.created', data: s },
      { event: 'workspace.updated', data: { ...ws, sessions: [s.id] } },
    ]);
  });

  it('names sessions shell / program basename with -2, -3 suffixes per workspace; rejects a given name already used', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'a' });
    model.createWorkspace({ name: 'b' });
    const names = [
      model.createSession({ workspace: 'a' }),
      model.createSession({ workspace: 'a' }),
      model.createSession({ workspace: 'a' }),
      model.createSession({ workspace: 'b' }),
      model.createSession({ workspace: 'a', exec: "sh -c 'exit 3'" }),
      model.createSession({ workspace: 'a', exec: '/usr/bin/sh' }),
      model.createSession({ workspace: 'a', name: 'worker' }),
      model.createSession({ workspace: 'b', name: 'worker' }),
      model.createSession({ workspace: 'a', name: 'shell-5' }),
      model.createSession({ workspace: 'a' }),
    ].map((s) => s.name);
    expect(names).toEqual(['shell', 'shell-2', 'shell-3', 'shell', 'sh', 'sh-2', 'worker', 'worker', 'shell-5', 'shell-4']);
    const count = model.listSessions().length;
    expectError(() => model.createSession({ workspace: 'a', name: 'worker' }), 'invalid_params');
    expectError(() => model.createSession({ workspace: 'a', name: ' shell ' }), 'invalid_params');
    expect(model.listSessions()).toHaveLength(count);
  });

  it('treats a blank name as not given and rejects names that look like IDs', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'w' });
    expect(model.createSession({ workspace: 'w', name: '  ' }).name).toBe('shell');
    expect(model.createSession({ workspace: 'w', name: ' x ' }).name).toBe('x');
    expectError(() => model.createSession({ workspace: 'w', name: 's_ab12' }), 'invalid_params');
    expectError(() => model.createSession({ workspace: 'w', name: 'ws_ab12' }), 'invalid_params');
    expectError(() => model.createSession({ workspace: 'w', name: 'a\nb' }), 'invalid_params');
    // Control characters (escape sequences) would reach the terminal of whoever lists the names.
    expectError(() => model.createSession({ workspace: 'w', name: 'a\x1b]0;x\x07' }), 'invalid_params');
    expectError(() => model.createSession({ workspace: 'w', name: 'a\x9bb' }), 'invalid_params');
    expectError(() => model.createWorkspace({ name: 'a\x7f' }), 'invalid_params');
    expectError(() => model.renameSession({ session: 'x', workspace: 'w', name: 's_ab12' }), 'invalid_params');
    expect(model.createSession({ workspace: 'w', exec: 's_ab12 --x' }).name).toBe('exec');
    // A default name follows the same rules (a saved state is checked against them on load).
    expect(model.createSession({ workspace: 'w', exec: '"/tmp/a\nb" --x' }).name).toBe('exec-2');
    expect(model.createSession({ workspace: 'w', exec: '"/tmp/ " --x' }).name).toBe('exec-3');
    expect(model.createSession({ workspace: 'w', exec: '"/tmp/a\x1bb" --x' }).name).toBe('exec-4');
  });

  it('exec sessions have mode exec and the command', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w', exec: 'claude --help', cwd: '/tmp/x' });
    expect(s.mode).toBe('exec');
    expect(s.exec).toBe('claude --help');
    expect(s.cwd).toBe('/tmp/x');
    expect(model.createSession({ workspace: 'w', exec: '  ' }).mode).toBe('shell');
  });

  it('keeps a given shell as the session\'s own, trimmed; refuses an empty one and one with exec', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    events.length = 0;
    const s = model.createSession({ workspace: 'w', shell: '  /bin/zsh -l ' });
    expect(s).toMatchObject({ mode: 'shell', exec: null, shell: '/bin/zsh -l' });
    expect(events[0]).toEqual({ event: 'session.created', data: s });
    expect(model.getSession(s.id)!.shell).toBe('/bin/zsh -l');
    expect(model.createSession({ workspace: 'w', shell: 'default' }).shell).toBe('default');
    expect(model.createSession({ workspace: 'w', shell: null }).shell).toBeNull();
    // An exec session never has a shell of its own; an empty exec is no exec.
    expect(model.createSession({ workspace: 'w', exec: 'top' }).shell).toBeNull();
    expect(model.createSession({ workspace: 'w', exec: ' ', shell: 'cmd' }).shell).toBe('cmd');
    const count = model.listSessions().length;
    for (const shell of ['', '  ']) {
      expect(() => model.createSession({ workspace: 'w', shell })).toThrow('shell must not be empty');
    }
    expectError(() => model.createSession({ workspace: 'w', shell: 3 }), 'invalid_params');
    expect(() => model.createSession({ workspace: 'w', exec: 'top', shell: '/bin/sh' })).toThrow('Give either exec or shell, not both');
    expectError(() => model.createSession({ workspace: 'w', exec: 'top', shell: '/bin/sh' }), 'invalid_params');
    expect(model.listSessions()).toHaveLength(count);
  });

  it('gives a split the own shell of the session it splits, unless a shell is given', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'w' });
    const own = model.createSession({ workspace: 'w', shell: '/bin/zsh' });
    const follows = model.createSession({ workspace: 'w' });
    const exec = model.createSession({ workspace: 'w', exec: 'top' });
    // The window's Split Session (after + splitOf) and an agent's --split-of (splitOf alone).
    expect(model.createSession({ workspace: 'w', after: own.id, splitOf: own.id }).shell).toBe('/bin/zsh');
    expect(model.createSession({ workspace: 'w', splitOf: own.id }).shell).toBe('/bin/zsh');
    expect(model.createSession({ workspace: 'w', splitOf: follows.id }).shell).toBeNull();
    expect(model.createSession({ workspace: 'w', splitOf: exec.id }).shell).toBeNull();
    expect(model.createSession({ workspace: 'w', splitOf: own.id, shell: 'default' }).shell).toBe('default');
    // A split that runs a program has no shell.
    expect(model.createSession({ workspace: 'w', splitOf: own.id, exec: 'top' }).shell).toBeNull();
    // Only a split inherits: a child or a session placed after one does not.
    expect(model.createSession({ workspace: 'w', after: own.id }).shell).toBeNull();
    expect(model.createSession({ workspace: 'w', parent: own.id }).shell).toBeNull();
  });

  it('sets the owner from an existing caller session and locks input', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'w' });
    const parent = model.createSession({ workspace: 'w' });
    const child = model.createSession({ workspace: 'w', owner: parent.id });
    expect(child.owner).toBe(parent.id);
    expect(child.userInput).toBe('locked');
    const orphan = model.createSession({ workspace: 'w', owner: 's_gone' });
    expect(orphan.owner).toBe('user');
    expect(orphan.userInput).toBe('unlocked');
  });

  it('lists all sessions in sidebar order or one workspace', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'a' });
    model.createWorkspace({ name: 'b' });
    const b1 = model.createSession({ workspace: 'b' });
    const a1 = model.createSession({ workspace: 'a' });
    const a2 = model.createSession({ workspace: 'a' });
    expect(model.listSessions().map((s) => s.id)).toEqual([a1.id, a2.id, b1.id]);
    expect(model.listSessions({ workspace: 'b' }).map((s) => s.id)).toEqual([b1.id]);
    expectError(() => model.listSessions({ workspace: 'nope' }), 'not_found');
  });

  it('renames, rejecting a name taken in the workspace', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const s1 = model.createSession({ workspace: 'w' });
    model.createSession({ workspace: 'w', name: 'other' });
    expect(model.renameSession({ session: 'shell', workspace: 'w', name: 'main' }).name).toBe('main');
    expect(events.at(-1)?.event).toBe('session.updated');
    expectError(() => model.renameSession({ session: s1.id, name: 'other' }), 'invalid_params');
    expectError(() => model.renameSession({ session: s1.id, name: '' }), 'invalid_params');
    const count = events.length;
    model.renameSession({ session: s1.id, name: 'main' });
    expect(events.length).toBe(count);
  });

  it('closes a session', () => {
    const { model, events } = setup();
    const ws = model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    events.length = 0;
    expect(model.closeSession({ session: s.id }).id).toBe(s.id);
    expect(events).toEqual([
      { event: 'session.closed', data: s },
      { event: 'workspace.updated', data: { ...ws, sessions: [] } },
    ]);
    expectError(() => model.closeSession({ session: s.id }), 'not_found');
  });

  it('returns copies, not internal objects', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    s.name = 'mutated';
    model.listWorkspaces()[0]!.sessions.push('s_fake');
    expect(model.getSession(s.id)?.name).toBe('shell');
    expect(model.listWorkspaces()[0]!.sessions).toEqual([s.id]);
  });
});

describe('name resolution', () => {
  it('finds workspaces by ID or name', () => {
    const { model } = setup();
    const a = model.createWorkspace({ name: 'a' });
    model.createWorkspace({ name: 'dup' });
    model.createWorkspace({ name: 'dup' });
    expect(model.resolveWorkspace(a.id).id).toBe(a.id);
    expect(model.resolveWorkspace('a').id).toBe(a.id);
    expectError(() => model.resolveWorkspace('nope'), 'not_found');
    expectError(() => model.resolveWorkspace('dup'), 'ambiguous');
    expectError(() => model.resolveWorkspace(undefined), 'invalid_params');
    expectError(() => model.resolveWorkspace(''), 'invalid_params');
    expectError(() => model.resolveWorkspace(3), 'invalid_params');
  });

  it('finds sessions by ID, or by name within a workspace', () => {
    const { model } = setup();
    const w = model.createWorkspace({ name: 'w' });
    model.createWorkspace({ name: 'v' });
    const s = model.createSession({ workspace: 'w', name: 'worker' });
    expect(model.resolveSession({ session: s.id }).id).toBe(s.id);
    expect(model.resolveSession({ session: s.id, workspace: 'w' }).id).toBe(s.id);
    expect(model.resolveSession({ session: 'worker', workspace: 'w' }).id).toBe(s.id);
    expect(model.resolveSession({ session: 'worker', workspace: w.id }).id).toBe(s.id);

    expectError(() => model.resolveSession({ session: s.id, workspace: 'v' }), 'not_found');
    expectError(() => model.resolveSession({ session: 'worker', workspace: 'v' }), 'not_found');
    expectError(() => model.resolveSession({ session: 'worker', workspace: 'nope' }), 'not_found');
    expectError(() => model.resolveSession({ session: 's_zzzz' }), 'not_found');
    expectError(() => model.resolveSession({ session: 'worker' }), 'invalid_params');
    expectError(() => model.resolveSession({}), 'invalid_params');
    expectError(() => model.resolveSession(undefined), 'invalid_params');
  });

  it('accepts a session ID with its workspace name even when that name is shared', () => {
    const { model } = setup();
    const w = model.createWorkspace({ name: 'dup' });
    model.createWorkspace({ name: 'dup' });
    const s = model.createSession({ workspace: w.id });
    expect(model.resolveSession({ session: s.id, workspace: 'dup' }).id).toBe(s.id);
    expectError(() => model.resolveSession({ session: s.id, workspace: 'other' }), 'not_found');
    expectError(() => model.resolveSession({ session: s.id, workspace: 3 }), 'invalid_params');
  });

  it('reports ambiguous session names', () => {
    const { model } = setup();
    const w = model.createWorkspace({ name: 'w' });
    model.createWorkspace({ name: 'w' });
    expectError(() => model.resolveSession({ session: 'shell', workspace: 'w' }), 'ambiguous');
    model.createSession({ workspace: w.id });
    expect(model.resolveSession({ session: 'shell', workspace: w.id }).workspace).toBe(w.id);
  });
});

describe('statuses', () => {
  function withSession() {
    const ctx = setup();
    ctx.model.createWorkspace({ name: 'w' });
    const s = ctx.model.createSession({ workspace: 'w' });
    ctx.events.length = 0;
    return { ...ctx, id: s.id };
  }

  it('setStatus sets the status, the message and the reported value', () => {
    const { model, events, id, tick } = withSession();
    tick();
    const s = model.setStatus({ session: id, state: 'working', msg: 'reading the diff' });
    expect(s.status).toEqual({ state: 'working', msg: 'reading the diff', at: 1001 });
    expect(model.getReported(id)).toBe('working');
    expect(events).toEqual([{ event: 'session.status', data: s }]);
    expectError(() => model.setStatus({ session: id, state: 'busy' }), 'invalid_params');
    expectError(() => model.setStatus({ session: id }), 'invalid_params');
  });

  it('markSeen resets blocked/done to idle and leaves reported alone', () => {
    const { model, id } = withSession();
    for (const state of ['blocked', 'done'] as const) {
      model.setStatus({ session: id, state, msg: 'm' });
      expect(model.markSeen({ session: id }).status).toMatchObject({ state: 'idle', msg: null });
      expect(model.getReported(id)).toBe(state);
    }
  });

  it('markSeen leaves working, error and idle alone without events', () => {
    const { model, events, id } = withSession();
    for (const state of ['working', 'error', 'idle'] as const) {
      model.setStatus({ session: id, state });
      events.length = 0;
      expect(model.markSeen({ session: id }).status.state).toBe(state);
      expect(events).toEqual([]);
    }
  });

  it('agent write/press clears reported and resets blocked/done', () => {
    const { model, events, id } = withSession();
    model.setStatus({ session: id, state: 'done' });
    events.length = 0;
    expect(model.agentInput(id).status.state).toBe('idle');
    expect(model.getReported(id)).toBeNull();
    expect(events.map((e) => e.event)).toEqual(['session.status']);

    model.setStatus({ session: id, state: 'working' });
    events.length = 0;
    expect(model.agentInput(id).status.state).toBe('working');
    expect(model.getReported(id)).toBeNull();
    expect(events).toEqual([]);
    expectError(() => model.agentInput('s_none'), 'not_found');
  });

  it('setStatedStatus sets and reports a state once, with the message rule of the hooks', () => {
    const { model, events, id } = withSession();
    model.setStatus({ session: id, state: 'working', msg: 'editing' });
    events.length = 0;
    model.setStatedStatus(id, 'working');
    expect(events).toEqual([]);
    model.setStatedStatus(id, 'blocked');
    model.setStatedStatus(id, 'blocked');
    expect(model.getSession(id)!.status).toMatchObject({ state: 'blocked', msg: 'editing' });
    model.setStatedStatus(id, 'working');
    expect(model.getSession(id)!.status).toMatchObject({ state: 'working', msg: 'editing' });
    model.setStatedStatus(id, 'idle');
    expect(model.getSession(id)!.status).toMatchObject({ state: 'idle', msg: null });
    expect(model.getReported(id)).toBe('idle');
    expect(events.map((e) => e.event)).toEqual(Array(3).fill('session.status'));
  });

  it('setStatedStatus idle after the user opened a blocked session, or an agent pressed a key in it, is reported and drops the kept message', () => {
    for (const answer of ['markSeen', 'agentInput'] as const) {
      const { model, events, id } = withSession();
      model.setStatus({ session: id, state: 'blocked', msg: 'm' });
      if (answer === 'markSeen') model.markSeen({ session: id });
      else model.agentInput(id);
      expect(model.getSession(id)!.status.state).toBe('idle');
      events.length = 0;
      model.setStatedStatus(id, 'idle');
      expect(model.getReported(id), answer).toBe('idle');
      expect(events.map((e) => e.event)).toEqual(['session.status']);
      expect(model.setStatus({ session: id, state: 'working', keepMsg: true }).status.msg).toBeNull();
    }
  });

  it('setStatedStatus blocked again after the user opened the session is blocked again, with the message', () => {
    const { model, id } = withSession();
    model.setStatus({ session: id, state: 'blocked', msg: 'm' });
    model.markSeen({ session: id });
    model.setStatedStatus(id, 'blocked');
    expect(model.getSession(id)!.status).toMatchObject({ state: 'blocked', msg: 'm' });
  });

  it('settleIdle gives idle without a message or a kept one; reported keeps done and error only', () => {
    const { model, events, id } = withSession();
    for (const state of ['done', 'error', 'blocked', 'working'] as const) {
      model.setStatus({ session: id, state, msg: 'm' });
      events.length = 0;
      model.settleIdle(id);
      model.settleIdle(id);
      expect(model.getSession(id)!.status).toMatchObject({ state: 'idle', msg: null });
      expect(model.getReported(id)).toBe(state === 'done' || state === 'error' ? state : null);
      expect(events.map((e) => e.event)).toEqual(['session.status']);
    }
    // Also when the user opened the blocked session: it is idle already.
    model.setStatus({ session: id, state: 'blocked', msg: 'm' });
    model.markSeen({ session: id });
    events.length = 0;
    model.settleIdle(id);
    expect(events).toEqual([]);
    expect(model.getReported(id)).toBeNull();
    expect(model.setStatus({ session: id, state: 'working', keepMsg: true }).status.msg).toBeNull();
  });

  it('reported starts empty', () => {
    const { model, id } = withSession();
    expect(model.getReported(id)).toBeNull();
    expect(model.getReported('s_none')).toBeNull();
  });
});

describe('status messages', () => {
  function withSession() {
    const ctx = setup();
    ctx.model.createWorkspace({ name: 'w' });
    const s = ctx.model.createSession({ workspace: 'w' });
    const id = s.id;
    const set = (state: string, extra: Record<string, unknown> = {}) =>
      ctx.model.setStatus({ session: id, state, ...extra }).status.msg;
    const hook = (state: string) => set(state, { keepMsg: true });
    return { ...ctx, id, set, hook };
  }

  it('nextStatusMsg: a given msg wins, a plain report clears, keepMsg keeps by state', () => {
    const working = { state: 'working' as const, msg: 'm', at: 0 };
    const done = { state: 'done' as const, msg: 'm', at: 0 };
    const empty = { state: 'idle' as const, msg: null, at: 0 };
    expect(nextStatusMsg(working, null, 'working', 'new', true)).toBe('new');
    expect(nextStatusMsg(working, null, 'working', '', true)).toBe('');
    expect(nextStatusMsg(working, 'k', 'working', undefined, false)).toBeNull();
    for (const state of ['working', 'blocked', 'error'] as const) {
      expect(nextStatusMsg(working, 'k', state, undefined, true)).toBe('m');
      expect(nextStatusMsg(empty, 'k', state, undefined, true)).toBe('k');
      expect(nextStatusMsg(empty, null, state, undefined, true)).toBeNull();
    }
    // `kept` exists only while the session is idle: from another state without a message, nothing comes back.
    const bare = { state: 'working' as const, msg: null, at: 0 };
    expect(nextStatusMsg(bare, null, 'working', undefined, true)).toBeNull();
    expect(nextStatusMsg(working, null, 'idle', undefined, true)).toBeNull();
    expect(nextStatusMsg(empty, 'k', 'idle', undefined, true)).toBeNull();
    expect(nextStatusMsg(working, null, 'done', undefined, true)).toBeNull();
    expect(nextStatusMsg(empty, 'k', 'done', undefined, true)).toBeNull();
    expect(nextStatusMsg(done, null, 'done', undefined, true)).toBe('m');
    // A done message tells what ended: a working, blocked or error hook report after it shows none.
    for (const state of ['working', 'blocked', 'error'] as const) {
      expect(nextStatusMsg(done, null, state, undefined, true)).toBeNull();
    }
    // A message stored with idle is not kept: idle shows no line, so a hook report does not revive it.
    const idleMsg = { state: 'idle' as const, msg: 'x', at: 0 };
    for (const state of ['working', 'blocked', 'error'] as const) {
      expect(nextStatusMsg(idleMsg, null, state, undefined, true)).toBeNull();
      expect(nextStatusMsg(idleMsg, 'k', state, undefined, true)).toBe('k');
    }
  });

  it('a keepMsg report does not bring back a message set with idle', () => {
    const { set, hook } = withSession();
    expect(set('idle', { msg: 'x' })).toBe('x');
    expect(hook('working')).toBeNull();
  });

  it('a keepMsg report keeps the message while working or blocked', () => {
    const { set, hook } = withSession();
    expect(set('working', { msg: 'running the tests' })).toBe('running the tests');
    expect(hook('working')).toBe('running the tests');
    expect(hook('blocked')).toBe('running the tests');
    expect(hook('working')).toBe('running the tests');
    expect(hook('error')).toBe('running the tests');
    expect(set('working', { msg: 'next step', keepMsg: true })).toBe('next step');
  });

  it('a keepMsg report clears it on done or idle from another state, keeps it on done from done, keeps no done message', () => {
    const { set, hook } = withSession();
    set('working', { msg: 'm' });
    expect(hook('done')).toBeNull();
    set('done', { msg: 'finished' });
    expect(hook('done')).toBe('finished');
    // An agent's `done --msg` mid-turn, then one more tool call (PostToolUse): no "working: finished".
    expect(hook('working')).toBeNull();
    set('done', { msg: 'finished' });
    expect(hook('blocked')).toBeNull();
    set('working', { msg: 'm' });
    expect(hook('idle')).toBeNull();
    set('idle', { msg: 'x' });
    expect(hook('idle')).toBeNull();
  });

  it('a plain report without msg clears it, and msg "" too', () => {
    const { set, hook } = withSession();
    set('working', { msg: 'm' });
    expect(set('working')).toBeNull();
    expect(hook('working')).toBeNull();
    set('working', { msg: 'm' });
    expect(set('working', { msg: '' })).toBe('');
  });

  it('markSeen or agentInput of a blocked session puts the message aside for the next keepMsg report', () => {
    const { model, id, set, hook } = withSession();
    for (const state of ['working', 'blocked'] as const) {
      set('blocked', { msg: 'waiting for the answer' });
      expect(model.markSeen({ session: id }).status).toMatchObject({ state: 'idle', msg: null });
      expect(model.getSession(id)?.status.msg).toBeNull();
      expect(hook(state)).toBe('waiting for the answer');
    }
    set('blocked', { msg: 'asked the orchestrator' });
    expect(model.agentInput(id).status).toMatchObject({ state: 'idle', msg: null });
    expect(hook('working')).toBe('asked the orchestrator');
  });

  it('keeps the message across two blocked reports each followed by markSeen, and across a press', () => {
    const { model, id, set, hook } = withSession();
    set('working', { msg: 'editing' });
    hook('blocked');
    model.markSeen({ session: id });
    expect(hook('blocked')).toBe('editing');
    model.markSeen({ session: id });
    expect(hook('working')).toBe('editing');

    hook('blocked');
    model.agentInput(id);
    expect(hook('working')).toBe('editing');
  });

  it('a plain report drops the kept message; the kept one is used once', () => {
    const { model, id, set, hook } = withSession();
    set('blocked', { msg: 'm' });
    model.markSeen({ session: id });
    // A plain blocked report without msg drops the kept message.
    set('blocked');
    model.markSeen({ session: id });
    expect(hook('working')).toBeNull();

    set('blocked', { msg: 'm' });
    model.markSeen({ session: id });
    expect(hook('working')).toBe('m');
    set('working');
    expect(hook('working')).toBeNull();
  });

  it('blocked seen, then an idle hook, then a working hook gives no message', () => {
    const { model, id, set, hook } = withSession();
    set('blocked', { msg: 'm' });
    model.markSeen({ session: id });
    expect(hook('idle')).toBeNull();
    expect(hook('working')).toBeNull();
  });

  it('the kept message is dropped by a plain set', () => {
    const { model, id, set, hook } = withSession();
    set('blocked', { msg: 'm' });
    model.markSeen({ session: id });
    set('working', { msg: 'other' });
    expect(set('working')).toBeNull();
    expect(hook('working')).toBeNull();
  });

  it('a done message is never put aside by markSeen or agentInput', () => {
    const { model, id, set, hook } = withSession();
    for (const reset of [() => model.markSeen({ session: id }), () => model.agentInput(id)]) {
      set('done', { msg: 'finished' });
      expect(reset().status).toMatchObject({ state: 'idle', msg: null });
      expect(hook('working')).toBeNull();
    }
  });

  it('dropKeptMsg (the end of the command line) drops the kept message', () => {
    const { model, id, set, hook } = withSession();
    set('blocked', { msg: 'm' });
    model.markSeen({ session: id });
    model.dropKeptMsg(id);
    expect(hook('working')).toBeNull();
  });

  it('a done session seen loses its message for good', () => {
    const { model, id, set, hook } = withSession();
    set('working', { msg: 'm' });
    set('done', { msg: 'finished' });
    model.markSeen({ session: id });
    expect(hook('working')).toBeNull();
  });

  it('the kept message never shows on the wire', () => {
    const { model, events, id, set } = withSession();
    set('blocked', { msg: 'secret' });
    events.length = 0;
    model.markSeen({ session: id });
    expect(JSON.stringify(events)).not.toContain('secret');
    expect(JSON.stringify(model.listSessions({}))).not.toContain('secret');
    expect(JSON.stringify(model.exportState())).not.toContain('secret');
  });

  it('keepMsg must be a boolean', () => {
    const { model, id } = withSession();
    for (const keepMsg of ['yes', 1, null, {}]) {
      expectError(() => model.setStatus({ session: id, state: 'working', keepMsg }), 'invalid_params');
    }
    expect(model.setStatus({ session: id, state: 'working', keepMsg: false }).status.msg).toBeNull();
  });
});

describe('input lock', () => {
  it('locks and unlocks agent-owned sessions; user sessions stay unlocked', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const parent = model.createSession({ workspace: 'w' });
    const child = model.createSession({ workspace: 'w', owner: parent.id });
    events.length = 0;
    expect(model.setUserInput({ session: child.id, userInput: 'unlocked' }).userInput).toBe('unlocked');
    expect(events.map((e) => e.event)).toEqual(['session.updated']);
    model.setUserInput({ session: child.id, userInput: 'unlocked' });
    expect(events.length).toBe(1);
    expect(model.setUserInput({ session: child.id, userInput: 'locked' }).userInput).toBe('locked');
    expectError(() => model.setUserInput({ session: parent.id, userInput: 'locked' }), 'invalid_params');
    expectError(() => model.setUserInput({ session: child.id, userInput: 'maybe' }), 'invalid_params');
  });
});

describe('host changes', () => {
  it('cwd and title update the session; exit marks it exited once', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w', exec: 'sh -c "exit 3"' });
    events.length = 0;
    model.setCwd(s.id, '/tmp');
    model.setCwd(s.id, '/tmp');
    model.setTitle(s.id, '✳ Review PR');
    model.setExited(s.id, 3);
    model.setExited(s.id, 4);
    expect(events.map((e) => e.event)).toEqual(['session.updated', 'session.updated', 'session.exited']);
    expect(model.getSession(s.id)).toMatchObject({ cwd: '/tmp', title: '✳ Review PR', state: 'exited', exitCode: 3 });
  });

  it('ignores closed sessions', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    model.closeSession({ session: s.id });
    events.length = 0;
    model.setCwd(s.id, '/x');
    model.setTitle(s.id, 't');
    model.setExited(s.id, 0);
    expect(events).toEqual([]);
  });
});

describe('programName', () => {
  it('takes the basename of the first word', () => {
    expect(programName("sh -c 'exit 3'")).toBe('sh');
    expect(programName('/usr/local/bin/claude --resume')).toBe('claude');
    expect(programName('"/Program Files/x/node.exe" a.js')).toBe('node');
    expect(programName('C:\\tools\\pwsh.EXE', 'win32')).toBe('pwsh');
    expect(programName('FOO=1 BAR=2 python3 x.py')).toBe('python3');
    expect(programName('FOO=1')).toBe('exec');
    expect(programName('FOO="a b" claude')).toBe('claude');
    expect(programName("FOO='a b' BAR=1 /bin/sh -c x")).toBe('sh');
  });

  it('reads backslash escapes as sh does on macOS/Linux', () => {
    expect(programName('my\\ tool --flag', 'linux')).toBe('my tool');
    expect(programName('/opt/My\\ App/bin/run', 'darwin')).toBe('run');
    expect(programName('"/opt/a\\"b/run" x', 'linux')).toBe('run');
  });
});

describe('Model state export and load', () => {
  it('exports workspaces and sessions without statuses, and the retired IDs', () => {
    const { model } = setup();
    const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
    const a = model.createSession({ workspace: ws.id });
    const b = model.createSession({ workspace: ws.id, owner: a.id });
    const gone = model.createSession({ workspace: ws.id });
    model.closeSession({ session: gone.id });
    model.setStatus({ session: a.id, state: 'done' });
    const state = model.exportState();
    expect(state.workspaces).toEqual([{ id: ws.id, name: 'w', cwd: '/w', sessions: [a.id, b.id], splits: [] }]);
    expect(state.sessions.map((s) => s.id)).toEqual([a.id, b.id]);
    expect(state.sessions[0]).not.toHaveProperty('status');
    expect(state.sessions[1]).toMatchObject({ owner: a.id, userInput: 'locked' });
    expect(state.retiredIds).toContain(gone.id);
  });

  it('loads a state without events: statuses idle, owners and locks kept, retired IDs never reused', () => {
    const { model: source } = setup();
    const ws = source.createWorkspace({ name: 'w', cwd: '/w' });
    const a = source.createSession({ workspace: ws.id });
    source.createSession({ workspace: ws.id, owner: a.id });
    const gone = source.createSession({ workspace: ws.id });
    source.closeSession({ session: gone.id });
    source.setStatus({ session: a.id, state: 'blocked' });

    const { model, events } = setup();
    model.load(source.exportState());
    expect(events).toEqual([]);
    expect(model.listSessions().map((s) => s.status.state)).toEqual(['idle', 'idle']);
    expect(model.listSessions()[1]).toMatchObject({ owner: a.id, userInput: 'locked' });
    expect(model.getReported(a.id)).toBeNull();
    expect(model.isIdTaken(gone.id)).toBe(true);
    expect(model.resolveSession({ session: 'shell', workspace: 'w' }).id).toBe(a.id);
    // New sessions continue normally after a load.
    expect(model.createSession({ workspace: 'w' }).name).toBe('shell-3');
  });

  it('saves and loads a session\'s own shell; a state without it follows the setting', () => {
    const { model: source } = setup();
    const ws = source.createWorkspace({ name: 'w', cwd: '/w' });
    const own = source.createSession({ workspace: ws.id, shell: 'git-bash' });
    const follows = source.createSession({ workspace: ws.id });
    const state = source.exportState();
    expect(state.sessions.map((s) => s.shell)).toEqual(['git-bash', null]);

    const { model } = setup();
    model.load(state);
    expect(model.getSession(own.id)!.shell).toBe('git-bash');
    expect(model.getSession(follows.id)!.shell).toBeNull();

    // A state of an older Mindal: sessions without the field.
    const old = structuredClone(state);
    for (const s of old.sessions) delete (s as { shell?: unknown }).shell;
    const { model: fromOld } = setup();
    fromOld.load(old);
    expect(fromOld.listSessions().map((s) => s.shell)).toEqual([null, null]);
  });

  it('refuses to load into a model that has state', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'w' });
    expect(() => model.load({ workspaces: [], sessions: [], retiredIds: [] })).toThrow(/empty model/);
  });
});

describe('bars', () => {
  const items = [{ type: 'text', text: 'Max 5x' }, { type: 'separator' }, { type: 'meter', value: 0.4, color: 'yellow' }];

  it('setBar stores the normalized items and emits session.bar only when they changed', () => {
    const { model, events, names } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    events.length = 0;
    const updated = model.setBar({ session: 'shell', workspace: 'w', items: [...items, { type: 'countdown', to: 5000, extra: 1 }] });
    expect(updated.bar).toEqual([...items, { type: 'countdown', to: 5000 }]);
    expect(events).toEqual([{ event: 'session.bar', data: updated }]);
    // Claude reports after every message: the same items again send nothing.
    model.setBar({ session: s.id, items: [...items, { type: 'countdown', to: 5000 }] });
    expect(names()).toEqual(['session.bar']);
    expect(model.setBar({ session: s.id, items: [] }).bar).toEqual([]);
    model.setBar({ session: s.id, items: [] });
    expect(names()).toEqual(['session.bar', 'session.bar']);
    expect(model.getSession(s.id)!.bar).toEqual([]);
  });

  it('setBar remembers the Claude session id: UUID only, kept over bar clears, dropped on exit and close', () => {
    const { model, names } = setup();
    model.createWorkspace({ name: 'w' });
    const a = model.createSession({ workspace: 'w' });
    const b = model.createSession({ workspace: 'w' });
    const id1 = '11111111-2222-4333-8444-555555555555';
    const id2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    model.setBar({ session: a.id, items, claudeSession: id1 });
    expect(model.findClaudeSessions(id1)).toEqual([a.id]);
    expect(model.findClaudeSessions(id1).at(-1)).toBe(a.id);
    // Absent or invalid: left as is. Clearing the bar and the memo never drops it.
    model.setBar({ session: a.id, items });
    model.setBar({ session: a.id, items, claudeSession: 'nope' });
    model.setBar({ session: a.id, items: [], memo: null });
    expect(model.findClaudeSessions(id1)).toEqual([a.id]);
    // Two Mindal sessions with the same id: the last reported wins.
    model.setBar({ session: b.id, items: [], claudeSession: id1 });
    expect(model.findClaudeSessions(id1).at(-1)).toBe(b.id);
    model.setBar({ session: b.id, items: [], claudeSession: id2 });
    expect(model.findClaudeSessions(id1).at(-1)).toBe(a.id);
    // null clears it (a routed background report); the bar is set as usual.
    model.setBar({ session: b.id, items, claudeSession: null });
    expect(model.findClaudeSessions(id2)).toEqual([]);
    expect(model.getSession(b.id)?.bar).toEqual(items);
    model.setBar({ session: b.id, items: [], claudeSession: id2 });
    // Not in events or the wire shape.
    expect(JSON.stringify(model.getSession(a.id))).not.toContain(id1);
    expect(names()).not.toContain('claude');
    model.setExited(a.id, 0);
    expect(model.findClaudeSessions(id1)).toEqual([]);
    model.closeSession({ session: b.id });
    expect(model.findClaudeSessions(id2).at(-1)).toBeUndefined();
  });

  it('keeps a restore line and the Claude session id outside the wire shape, saves them, and tells onSavedChange', () => {
    const changed: string[] = [];
    const model = new Model({ defaultCwd: HOME, now: () => 1, onSavedChange: (id) => changed.push(id) });
    const events: EventMessage[] = [];
    model.subscribe((e) => events.push(e));
    model.createWorkspace({ name: 'w' });
    const a = model.createSession({ workspace: 'w' });
    const b = model.createSession({ workspace: 'w' });
    const id1 = '11111111-2222-4333-8444-555555555555';
    const id2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    events.length = 0;
    model.setRestoreLine(a.id, { line: 'claude --model opus', cwd: '/p' });
    model.setRestoreLine(a.id, { line: 'claude --model opus', cwd: '/p' }); // the same: no change
    model.setClaudeSession(a.id, id1);
    model.setClaudeSession(a.id, id1);
    expect(changed).toEqual([a.id, a.id]);
    expect(model.restoreLineOf(a.id)).toEqual({ line: 'claude --model opus', cwd: '/p' });
    expect(model.claudeSessionOf(a.id)).toBe(id1);
    expect(model.restoreLineOf(b.id)).toBeNull();
    expect(model.claudeSessionOf(b.id)).toBeNull();
    // Not in events or the wire shape; in the saved state of the sessions that have them.
    expect(events).toEqual([]);
    expect(JSON.stringify(model.getSession(a.id))).not.toContain('claude --model');
    expect(JSON.stringify(model.listSessions())).not.toContain(id1);
    const state = model.exportState();
    expect(state.sessions[0]).toMatchObject({ id: a.id, restoreLine: { line: 'claude --model opus', cwd: '/p' }, claudeSession: id1 });
    expect(state.sessions[1]).not.toHaveProperty('restoreLine');
    expect(state.sessions[1]).not.toHaveProperty('claudeSession');
    // A changed Claude id from a status line report (setBar) tells onSavedChange; the same one does not.
    changed.length = 0;
    model.setBar({ session: a.id, items: [], claudeSession: id1 });
    expect(changed).toEqual([]);
    model.setBar({ session: a.id, items: [], claudeSession: id2 });
    expect(changed).toEqual([a.id]);
    model.setClaudeSession(a.id, null);
    model.setClaudeSession(a.id, 'not-a-uuid');
    expect(model.claudeSessionOf(a.id)).toBeNull();
    expect(changed).toEqual([a.id, a.id]);
    // Loaded back with the state, still outside the wire shape.
    model.setClaudeSession(a.id, id2);
    const loaded = new Model({ defaultCwd: HOME });
    loaded.load(parseSavedState({ version: 1, ...model.exportState() }));
    expect(loaded.restoreLineOf(a.id)).toEqual({ line: 'claude --model opus', cwd: '/p' });
    expect(loaded.claudeSessionOf(a.id)).toBe(id2);
    expect(loaded.getSession(a.id)).not.toHaveProperty('restoreLine');
    expect(loaded.getSession(a.id)).not.toHaveProperty('claudeSession');
    // Cleared when the line ends, when the session exits (both) and when it closes.
    changed.length = 0;
    model.setRestoreLine(a.id, null);
    model.setRestoreLine(a.id, null);
    expect(changed).toEqual([a.id]);
    model.setRestoreLine(a.id, { line: 'claude', cwd: '/p' });
    model.setExited(a.id, 0);
    expect(model.restoreLineOf(a.id)).toBeNull();
    expect(model.claudeSessionOf(a.id)).toBeNull();
    model.setRestoreLine(a.id, { line: 'claude', cwd: '/p' }); // an exited session keeps none
    model.setClaudeSession(a.id, id1);
    expect(model.restoreLineOf(a.id)).toBeNull();
    expect(model.claudeSessionOf(a.id)).toBeNull();
    model.setRestoreLine(b.id, { line: 'claude', cwd: '/p' });
    model.closeSession({ session: b.id });
    expect(model.restoreLineOf(b.id)).toBeNull();
    model.setRestoreLine('s_none', { line: 'claude', cwd: '/p' }); // unknown: ignored
    expect(model.exportState().sessions.some((s) => 'restoreLine' in s)).toBe(false);
  });

  it('setBar rejects invalid items without changing the bar', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    model.setBar({ session: s.id, items });
    events.length = 0;
    expectError(() => model.setBar({ session: s.id }), 'invalid_params');
    expectError(() => model.setBar({ session: s.id, items: [{ type: 'bogus' }] }), 'invalid_params');
    expectError(() => model.setBar({ session: 's_none', items: [] }), 'not_found');
    expect(events).toEqual([]);
    expect(model.getSession(s.id)!.bar).toEqual(items);
  });

  it('clears the bar when the session exits, before session.exited', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const a = model.createSession({ workspace: 'w' });
    const b = model.createSession({ workspace: 'w' });
    model.setBar({ session: a.id, items });
    events.length = 0;
    model.setExited(a.id, 0);
    expect(events.map((e) => [e.event, (e.data as { id: string }).id, (e.data as { bar: unknown[] }).bar])).toEqual([
      ['session.bar', a.id, []],
      ['session.exited', a.id, []],
    ]);
    events.length = 0;
    // An empty bar sends no session.bar.
    model.setExited(b.id, 0);
    expect(events.map((e) => e.event)).toEqual(['session.exited']);
  });

  it('refuses items for an exited session, so its bar stays empty', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    model.setExited(s.id, 0);
    events.length = 0;
    // A status line run still in flight when the process exited arrives too late.
    expectError(() => model.setBar({ session: s.id, items }), 'exited');
    expectError(() => model.setBar({ session: s.id, items: [{ type: 'bogus' }] }), 'invalid_params');
    expect(model.setBar({ session: s.id, items: [] }).bar).toEqual([]);
    expect(events).toEqual([]);
    expect(model.getSession(s.id)!.bar).toEqual([]);
  });

  it('keeps the memo of the last setBar for getBar, never in the session, events or the saved state', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    expect(model.getBar({ session: s.id })).toEqual({ items: [], memo: null });
    events.length = 0;
    const memo = { limits: { fiveHour: { used: 42, resetsAt: 5000 } } };
    const updated = model.setBar({ session: s.id, items, memo });
    expect(updated).not.toHaveProperty('memo');
    expect(model.getBar({ session: 'shell', workspace: 'w' })).toEqual({ items, memo });
    expect(JSON.stringify(events)).not.toContain('resetsAt');
    expect(JSON.stringify(model.exportState())).not.toContain('resetsAt');
    // A copy: changing what was given or returned changes nothing kept.
    memo.limits.fiveHour.used = 1;
    (model.getBar({ session: s.id }).memo as typeof memo).limits.fiveHour.used = 2;
    expect(model.getBar({ session: s.id }).memo).toEqual({ limits: { fiveHour: { used: 42, resetsAt: 5000 } } });
    // Replaced on the next setBar, removed when it has none (or null); the same items send nothing.
    model.setBar({ session: s.id, items, memo: 'next' });
    expect(model.getBar({ session: s.id }).memo).toBe('next');
    model.setBar({ session: s.id, items });
    expect(model.getBar({ session: s.id }).memo).toBeNull();
    model.setBar({ session: s.id, items, memo: 'again' });
    model.setBar({ session: s.id, items, memo: null });
    expect(model.getBar({ session: s.id }).memo).toBeNull();
    expect(events.map((e) => e.event)).toEqual(['session.bar']);
    expectError(() => model.getBar({ session: 's_none' }), 'not_found');
  });

  it('clears the memo with the bar: items [] and exit', () => {
    const { model } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    model.setBar({ session: s.id, items, memo: { a: 1 } });
    model.setBar({ session: s.id, items: [], memo: { a: 1 } });
    expect(model.getBar({ session: s.id })).toEqual({ items: [], memo: null });
    model.setBar({ session: s.id, items, memo: { a: 1 } });
    model.setExited(s.id, 0);
    expect(model.getBar({ session: s.id })).toEqual({ items: [], memo: null });
  });

  it('refuses a memo over 4 KB as JSON without changing the bar or the memo', () => {
    const { model, events } = setup();
    model.createWorkspace({ name: 'w' });
    const s = model.createSession({ workspace: 'w' });
    model.setBar({ session: s.id, items, memo: 'kept' });
    events.length = 0;
    // 4096 bytes as JSON is accepted (the quotes count), one more is not; bytes, not characters.
    const fits = 'x'.repeat(4094);
    expectError(() => model.setBar({ session: s.id, items: [], memo: `${fits}x` }), 'invalid_params');
    expectError(() => model.setBar({ session: s.id, items: [], memo: 'é'.repeat(2048) }), 'invalid_params');
    expect(events).toEqual([]);
    expect(model.getBar({ session: s.id })).toEqual({ items, memo: 'kept' });
    model.setBar({ session: s.id, items, memo: fits });
    expect(model.getBar({ session: s.id }).memo).toBe(fits);
  });

  it('is not exported, and loaded sessions start without one', () => {
    const { model: source } = setup();
    source.createWorkspace({ name: 'w' });
    const s = source.createSession({ workspace: 'w' });
    source.setBar({ session: s.id, items });
    const state = source.exportState();
    expect(state.sessions[0]).not.toHaveProperty('bar');
    const { model } = setup();
    model.load(state);
    expect(model.getSession(s.id)!.bar).toEqual([]);
  });
});

describe('moving workspaces and sessions', () => {
  function threeWorkspaces() {
    const ctx = setup();
    const [a, b, c] = ['A', 'B', 'C'].map((name) => ctx.model.createWorkspace({ name }));
    ctx.events.length = 0;
    return { ...ctx, a: a!, b: b!, c: c!, order: () => ctx.model.listWorkspaces().map((w) => w.name).join('') };
  }

  it('moves a workspace with to (the final position), last, before and after', () => {
    const { model, events, order } = threeWorkspaces();
    expect(model.moveWorkspace({ workspace: 'A', to: 3 }).position).toBe(3);
    expect(order()).toBe('BCA');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'workspaces.reordered' });
    expect((events[0] as { data: { order: string[] } }).data.order).toEqual(model.listWorkspaces().map((w) => w.id));
    model.moveWorkspace({ workspace: 'A', to: 1 });
    expect(order()).toBe('ABC');
    model.moveWorkspace({ workspace: 'A', to: 'last' });
    expect(order()).toBe('BCA');
    model.moveWorkspace({ workspace: 'A', before: 'B' });
    expect(order()).toBe('ABC');
    model.moveWorkspace({ workspace: 'A', after: 'C' });
    expect(order()).toBe('BCA');
    model.moveWorkspace({ workspace: 'C', after: 'A' }); // moving down: after the one below
    expect(order()).toBe('BAC');
    model.moveWorkspace({ workspace: 'C', before: 'B' }); // moving up
    expect(order()).toBe('CBA');
    expect(model.moveWorkspace({ workspace: 'A', to: 2 })).toMatchObject({ name: 'A', position: 2 });
    expect(order()).toBe('CAB');
  });

  it('a move to the same place changes nothing, emits nothing and still gives the position', () => {
    const { model, events, order } = threeWorkspaces();
    expect(model.moveWorkspace({ workspace: 'B', to: 2 }).position).toBe(2);
    expect(model.moveWorkspace({ workspace: 'C', to: 'last' }).position).toBe(3);
    expect(model.moveWorkspace({ workspace: 'B', after: 'A' }).position).toBe(2);
    expect(model.moveWorkspace({ workspace: 'B', before: 'C' }).position).toBe(2);
    expect(order()).toBe('ABC');
    expect(events).toEqual([]);
  });

  it('rejects wrong workspace move parameters', () => {
    const { model, order } = threeWorkspaces();
    expectError(() => model.moveWorkspace({ workspace: 'A' }), 'invalid_params');
    expectError(() => model.moveWorkspace({ workspace: 'A', to: 1, before: 'B' }), 'invalid_params');
    expectError(() => model.moveWorkspace({ workspace: 'A', before: 'B', after: 'C' }), 'invalid_params');
    expectError(() => model.moveWorkspace({ workspace: 'A', to: 0 }), 'invalid_params');
    expectError(() => model.moveWorkspace({ workspace: 'A', to: -1 }), 'invalid_params');
    expectError(() => model.moveWorkspace({ workspace: 'A', to: 1.5 }), 'invalid_params');
    expectError(() => model.moveWorkspace({ workspace: 'A', to: '2' }), 'invalid_params');
    expectError(() => model.moveWorkspace({ workspace: 'A', to: 4 }), 'invalid_params');
    expect(() => model.moveWorkspace({ workspace: 'A', to: 9 })).toThrow('position 9 out of range 1..3');
    expectError(() => model.moveWorkspace({ workspace: 'A', before: 'A' }), 'invalid_params');
    expectError(() => model.moveWorkspace({ workspace: 'A', after: 'nope' }), 'not_found');
    expectError(() => model.moveWorkspace({ workspace: 'nope', to: 1 }), 'not_found');
    expectError(() => model.moveWorkspace({ to: 1 }), 'invalid_params');
    expect(order()).toBe('ABC');
  });

  function threeSessions() {
    const ctx = setup();
    const ws = ctx.model.createWorkspace({ name: 'w' });
    const other = ctx.model.createWorkspace({ name: 'o' });
    const mk = (name: string) => ctx.model.createSession({ workspace: ws.id, name });
    const [x, y, z] = [mk('x'), mk('y'), mk('z')];
    const foreign = ctx.model.createSession({ workspace: other.id, name: 'f' });
    ctx.events.length = 0;
    const order = () =>
      ctx.model
        .listSessions({ workspace: 'w' })
        .map((s) => s.name)
        .join('');
    return { ...ctx, ws, x: x!, y: y!, z: z!, foreign, order };
  }

  it('moves a session within its workspace and emits workspace.updated', () => {
    const { model, events, order, x, z } = threeSessions();
    expect(model.moveSession({ session: 'x', workspace: 'w', to: 3 })).toMatchObject({ name: 'x', position: 3 });
    expect(order()).toBe('yzx');
    expect(events.map((e) => e.event)).toEqual(['workspace.updated']);
    expect((events[0]!.data as { sessions: string[] }).sessions).toEqual(model.getWorkspace(x.workspace)!.sessions);
    model.moveSession({ session: x.id, to: 1 });
    expect(order()).toBe('xyz');
    model.moveSession({ session: x.id, to: 'last' });
    expect(order()).toBe('yzx');
    model.moveSession({ session: x.id, before: 'y' }); // anchors by name resolve in the session's workspace
    expect(order()).toBe('xyz');
    model.moveSession({ session: x.id, after: z.id });
    expect(order()).toBe('yzx');
    model.moveSession({ session: z.id, before: x.id });
    expect(order()).toBe('yzx');
    expect(events).toHaveLength(5);
  });

  it('a session move to the same place emits nothing', () => {
    const { model, events, y } = threeSessions();
    expect(model.moveSession({ session: y.id, to: 2 }).position).toBe(2);
    expect(model.moveSession({ session: y.id, after: 'x' }).position).toBe(2);
    expect(events).toEqual([]);
  });

  it('rejects wrong session move parameters', () => {
    const { model, order, x, foreign } = threeSessions();
    expectError(() => model.moveSession({ session: x.id }), 'invalid_params');
    expectError(() => model.moveSession({ session: x.id, to: 1, after: 'y' }), 'invalid_params');
    expectError(() => model.moveSession({ session: x.id, to: 0 }), 'invalid_params');
    expectError(() => model.moveSession({ session: x.id, to: 4 }), 'invalid_params');
    expectError(() => model.moveSession({ session: x.id, before: x.id }), 'invalid_params');
    expectError(() => model.moveSession({ session: x.id, before: foreign.id }), 'invalid_params');
    expectError(() => model.moveSession({ session: x.id, after: 'nope' }), 'not_found');
    expectError(() => model.moveSession({ session: x.id, after: 's_zzzz' }), 'not_found');
    expectError(() => model.moveSession({ session: 'x', to: 1 }), 'invalid_params');
    expectError(() => model.moveSession({ session: 's_zzzz', to: 1 }), 'not_found');
    expect(order()).toBe('xyz');
  });

  it('keeps the order through export and load, and loads a state file in its stored order', () => {
    const { model, order } = threeWorkspaces();
    model.createSession({ workspace: 'A', name: 'one' });
    model.createSession({ workspace: 'A', name: 'two' });
    model.moveWorkspace({ workspace: 'A', to: 'last' });
    model.moveSession({ session: 'two', workspace: 'A', to: 1 });
    expect(order()).toBe('BCA');
    const state = JSON.parse(JSON.stringify(model.exportState()));
    const { model: loaded } = setup();
    loaded.load(state);
    expect(loaded.listWorkspaces().map((w) => w.name)).toEqual(['B', 'C', 'A']);
    expect(loaded.listSessions().map((s) => s.name)).toEqual(['two', 'one']);
    // The format is the same ordered arrays: no new field.
    expect(Object.keys(state).sort()).toEqual(['retiredIds', 'sessions', 'workspaces']);

    // A hand-written file in the saved format, in a non-alphabetical order, loads as it stands.
    const saved = (id: string, workspace: string, name: string) => ({
      id, workspace, name, cwd: HOME, mode: 'shell', exec: null, owner: 'user', userInput: 'unlocked', state: 'running', exitCode: null,
    });
    const old = parseSavedState({
      version: 1,
      workspaces: [
        { id: 'ws_zzzz', name: 'zulu', cwd: HOME, sessions: ['s_bbbb', 's_aaaa'] },
        { id: 'ws_aaaa', name: 'alpha', cwd: HOME, sessions: [] },
      ],
      sessions: [saved('s_aaaa', 'ws_zzzz', 'first'), saved('s_bbbb', 'ws_zzzz', 'second')],
    });
    const { model: fromOld } = setup();
    fromOld.load(old);
    expect(fromOld.listWorkspaces().map((w) => w.name)).toEqual(['zulu', 'alpha']);
    expect(fromOld.listSessions().map((s) => s.name)).toEqual(['second', 'first']);
  });
});

describe('session tree', () => {
  /** A workspace `w` and helpers: `tree()` prints the order with depths (`a b.c` = b is a's child, c b's). */
  function tree() {
    const ctx = setup();
    const ws = ctx.model.createWorkspace({ name: 'w', cwd: '/p/w' });
    const make = (name: string, parent?: string): string => ctx.model.createSession({ workspace: 'w', name, ...(parent ? { parent } : {}) }).id;
    const shape = (): string => {
      const sessions = ctx.model.listSessions({ workspace: 'w' });
      const byId = new Map(sessions.map((s) => [s.id, s]));
      const depth = (id: string): number => {
        const p = byId.get(id)!.parent;
        return p === null ? 0 : depth(p) + 1;
      };
      return sessions.map((s) => `${'.'.repeat(depth(s.id))}${s.name}`).join(' ');
    };
    return { ...ctx, ws, make, shape };
  }

  it('creates a child after its parent\'s last descendant; parent null and folded false by default', () => {
    const { model, events, make, shape } = tree();
    const a = make('a');
    make('b');
    const a1 = make('a1', a);
    make('a1x', a1);
    events.length = 0;
    const a2 = model.createSession({ workspace: 'w', name: 'a2', parent: a });
    expect(a2).toMatchObject({ parent: a, folded: false });
    expect(shape()).toBe('a .a1 ..a1x .a2 b');
    expect(events.map((e) => e.event)).toEqual(['session.created', 'workspace.updated']);
    expect(events[0]!.data).toMatchObject({ id: a2.id, parent: a });
    expect(model.getSession(a)!.parent).toBeNull();
  });

  it('makes a top-level session for a parent that is closed, unknown or in another workspace; top excludes parent', () => {
    const { model, make, shape } = tree();
    const a = make('a');
    const other = model.createWorkspace({ name: 'o' });
    const foreign = model.createSession({ workspace: other.id }).id;
    expect(model.createSession({ workspace: 'w', name: 'x', parent: foreign }).parent).toBeNull();
    expect(model.createSession({ workspace: 'w', name: 'y', parent: 's_zzzz' }).parent).toBeNull();
    const gone = make('gone');
    model.closeSession({ session: gone });
    expect(model.createSession({ workspace: 'w', name: 'z', parent: gone }).parent).toBeNull();
    expect(model.createSession({ workspace: 'w', name: 't', top: true }).parent).toBeNull();
    expect(model.createSession({ workspace: 'w', name: 'c', parent: a, top: false }).parent).toBe(a);
    expect(shape()).toBe('a .c x y z t');
    expectError(() => model.createSession({ workspace: 'w', parent: a, top: true }), 'invalid_params');
    expectError(() => model.createSession({ workspace: 'w', top: 'yes' }), 'invalid_params');
    expectError(() => model.createSession({ workspace: 'w', parent: 5 }), 'invalid_params');
  });

  it('resolves a parent given by name in the workspace; an unknown name is not_found', () => {
    const { model, make, shape } = tree();
    const a = make('a');
    const other = model.createWorkspace({ name: 'o' });
    model.createSession({ workspace: other.id, name: 'far' });
    expect(model.createSession({ workspace: 'w', name: 'a1', parent: 'a' }).parent).toBe(a);
    expectError(() => model.createSession({ workspace: 'w', parent: 'none' }), 'not_found');
    expectError(() => model.createSession({ workspace: 'w', parent: 'far' }), 'not_found');
    expect(shape()).toBe('a .a1');
  });

  it('moves a session with its descendants among its siblings; to counts siblings, position the display order', () => {
    const { model, events, make, shape } = tree();
    const a = make('a');
    const a1 = make('a1', a);
    make('a1x', a1);
    make('a2', a);
    make('a3', a);
    make('b');
    events.length = 0;
    expect(model.moveSession({ session: a1, to: 'last' })).toMatchObject({ name: 'a1', position: 4 });
    expect(shape()).toBe('a .a2 .a3 .a1 ..a1x b');
    expect(events.map((e) => e.event)).toEqual(['workspace.updated']);
    expect((events[0]!.data as { sessions: string[] }).sessions).toEqual(model.getWorkspace(model.getSession(a)!.workspace)!.sessions);
    model.moveSession({ session: a1, to: 1 });
    expect(shape()).toBe('a .a1 ..a1x .a2 .a3 b');
    model.moveSession({ session: a1, after: 'a2' });
    expect(shape()).toBe('a .a2 .a1 ..a1x .a3 b');
    model.moveSession({ session: 'a3', workspace: 'w', before: 'a2' });
    expect(shape()).toBe('a .a3 .a2 .a1 ..a1x b');
    // A top-level move takes the whole block along.
    expect(model.moveSession({ session: a, to: 2 })).toMatchObject({ position: 2 });
    expect(shape()).toBe('b a .a3 .a2 .a1 ..a1x');
    events.length = 0;
    expect(model.moveSession({ session: a, to: 'last' }).position).toBe(2);
    expect(events).toEqual([]);
  });

  it('rejects a move whose anchor is not a sibling or whose to is past the siblings', () => {
    const { model, make, shape } = tree();
    const a = make('a');
    const a1 = make('a1', a);
    const a1x = make('a1x', a1);
    make('b');
    expectError(() => model.moveSession({ session: a1, to: 2 }), 'invalid_params');
    // Top-level siblings leave the children out: b's position is 4, its place among siblings 2.
    expect(() => model.moveSession({ session: 'b', workspace: 'w', to: 3 })).toThrow("to 3 is past the session's 2 siblings");
    expectError(() => model.moveSession({ session: a1, before: 'b', workspace: 'w' }), 'invalid_params');
    expectError(() => model.moveSession({ session: a1, after: a }), 'invalid_params');
    expectError(() => model.moveSession({ session: a1x, before: a1 }), 'invalid_params');
    expectError(() => model.moveSession({ session: a, after: a1x }), 'invalid_params');
    expect(shape()).toBe('a .a1 ..a1x b');
  });

  it('closing a parent moves its children up to its parent in place, with session.updated for each', () => {
    const { model, events, make, shape } = tree();
    const a = make('a');
    const a1 = make('a1', a);
    const a1x = make('a1x', a1);
    const a1y = make('a1y', a1);
    make('a2', a);
    make('b');
    events.length = 0;
    model.closeSession({ session: a1 });
    expect(shape()).toBe('a .a1x .a1y .a2 b');
    expect(events.map((e) => e.event)).toEqual(['session.closed', 'session.updated', 'session.updated', 'workspace.updated']);
    expect(events[1]!.data).toMatchObject({ id: a1x, parent: a });
    expect(events[2]!.data).toMatchObject({ id: a1y, parent: a });
    model.closeSession({ session: a });
    expect(shape()).toBe('a1x a1y a2 b');
    // A new child of a re-parented session still goes after its block.
    make('n', a1x);
    expect(shape()).toBe('a1x .n a1y a2 b');
  });

  it('closing with withHelpers closes the whole subtree, deepest and last rows first, the session last', () => {
    const { model, events, make, shape } = tree();
    const a = make('a');
    const a1 = make('a1', a);
    const a1x = make('a1x', a1);
    const a1y = make('a1y', a1);
    const a2 = make('a2', a);
    const b = make('b');
    const b1 = make('b1', b);
    expect(model.descendants(a)).toEqual([a1, a1x, a1y, a2]);
    expect(model.descendants(a1)).toEqual([a1x, a1y]);
    expect(model.descendants(b1)).toEqual([]);
    expect(model.descendants('s_zzzz')).toEqual([]);
    events.length = 0;
    expect(model.closeSession({ session: a1, withHelpers: true })).toMatchObject({ id: a1, name: 'a1', parent: a });
    expect(shape()).toBe('a .a2 b .b1');
    expect(events.map((e) => [e.event, (e.data as { name?: string }).name])).toEqual([
      ['session.closed', 'a1y'],
      ['session.closed', 'a1x'],
      ['session.closed', 'a1'],
      ['workspace.updated', 'w'],
    ]);
    // Closed IDs are retired and every helper is gone; sessions outside keep their parents.
    for (const id of [a1, a1x, a1y]) {
      expect(model.getSession(id)).toBeUndefined();
      expect(model.isIdTaken(id)).toBe(true);
    }
    expect(model.getSession(a2)?.parent).toBe(a);
    expect(model.getSession(b1)?.parent).toBe(b);
    events.length = 0;
    model.closeSession({ session: 'a', workspace: 'w', withHelpers: true });
    expect(shape()).toBe('b .b1');
    expect(events.map((e) => [e.event, (e.data as { name?: string }).name])).toEqual([
      ['session.closed', 'a2'],
      ['session.closed', 'a'],
      ['workspace.updated', 'w'],
    ]);
  });

  it('withHelpers on a session without children closes it alone; false or absent moves children up', () => {
    const { model, events, make, shape } = tree();
    const a = make('a');
    const a1 = make('a1', a);
    make('a1x', a1);
    const lone = make('lone');
    events.length = 0;
    model.closeSession({ session: lone, withHelpers: true });
    expect(events.map((e) => e.event)).toEqual(['session.closed', 'workspace.updated']);
    expect(shape()).toBe('a .a1 ..a1x');
    model.closeSession({ session: a1, withHelpers: false });
    expect(shape()).toBe('a .a1x');
    model.closeSession({ session: a });
    expect(shape()).toBe('a1x');
  });

  it('refuses a withHelpers that is not a boolean and closes nothing', () => {
    const { model, make, shape } = tree();
    const a = make('a');
    make('a1', a);
    expectError(() => model.closeSession({ session: a, withHelpers: 'yes' }), 'invalid_params');
    expectError(() => model.closeSession({ session: a, withHelpers: 1 }), 'invalid_params');
    expectError(() => model.closeSession({ session: a, withHelpers: null }), 'invalid_params');
    expect(shape()).toBe('a .a1');
  });

  it('withHelpers unfolds a folded parent left without children and sends one session.updated', () => {
    const { model, events, make } = tree();
    const a = make('a');
    const a1 = make('a1', a);
    make('a1x', a1);
    model.foldSession({ session: a, folded: true });
    model.foldSession({ session: a1, folded: true });
    events.length = 0;
    model.closeSession({ session: a1, withHelpers: true });
    expect(events.map((e) => [e.event, (e.data as { name?: string }).name])).toEqual([
      ['session.closed', 'a1x'],
      ['session.closed', 'a1'],
      ['session.updated', 'a'],
      ['workspace.updated', 'w'],
    ]);
    expect(model.getSession(a)?.folded).toBe(false);
  });

  it('closing a workspace closes parents and children without re-parenting events', () => {
    const { model, events, make } = tree();
    const a = make('a');
    make('a1', a);
    events.length = 0;
    model.closeWorkspace({ workspace: 'w' });
    expect(events.map((e) => e.event)).toEqual(['session.closed', 'session.closed', 'workspace.closed']);
    // The child closes with the parent it had.
    expect(events[1]!.data).toMatchObject({ name: 'a1', parent: a });
  });

  it('fold sets folded with session.updated only on a change, and checks its value', () => {
    const { model, events, make } = tree();
    const a = make('a');
    make('a1', a);
    events.length = 0;
    expect(model.foldSession({ session: a, folded: true })).toMatchObject({ id: a, folded: true });
    expect(model.foldSession({ session: 'a', workspace: 'w', folded: true }).folded).toBe(true);
    expect(events.map((e) => e.event)).toEqual(['session.updated']);
    expect(events[0]!.data).toMatchObject({ id: a, folded: true });
    expect(model.foldSession({ session: a, folded: false }).folded).toBe(false);
    expectError(() => model.foldSession({ session: a }), 'invalid_params');
    expectError(() => model.foldSession({ session: a, folded: 'yes' }), 'invalid_params');
    expectError(() => model.foldSession({ session: 's_zzzz', folded: true }), 'not_found');
  });

  it('keeps a session without children unfolded: fold changes nothing, and losing the last child unfolds it', () => {
    const { model, events, make } = tree();
    const a = make('a');
    events.length = 0;
    expect(model.foldSession({ session: a, folded: true }).folded).toBe(false);
    expect(events).toEqual([]);
    const a1 = make('a1', a);
    const b1 = make('b1', a1);
    model.foldSession({ session: a, folded: true });
    model.foldSession({ session: a1, folded: true });
    // a1 closes: its child moves up to a, which keeps a child and stays folded.
    events.length = 0;
    model.closeSession({ session: a1 });
    expect(model.getSession(a)?.folded).toBe(true);
    expect(events.map((e) => e.event)).toEqual(['session.closed', 'session.updated', 'workspace.updated']);
    // Its last child closes: a is unfolded (session.updated), and a new child is not hidden.
    events.length = 0;
    model.closeSession({ session: b1 });
    expect(events.map((e) => [e.event, (e.data as { name?: string }).name])).toEqual([
      ['session.closed', 'b1'],
      ['session.updated', 'a'],
      ['workspace.updated', 'w'],
    ]);
    expect(model.getSession(a)?.folded).toBe(false);
    expect(model.getSession(make('a2', a))?.folded).toBe(false);
    expect(model.getSession(a)?.folded).toBe(false);
  });

  it('exports and loads parent and folded', () => {
    const { model, make } = tree();
    const a = make('a');
    make('a1', a);
    model.foldSession({ session: a, folded: true });
    const state = parseSavedState(JSON.parse(JSON.stringify({ version: 1, ...model.exportState() })));
    expect(state.sessions.map((s) => [s.name, s.parent, s.folded])).toEqual([
      ['a', null, true],
      ['a1', a, false],
    ]);
    const loaded = new Model({ defaultCwd: HOME });
    loaded.load(state);
    expect(loaded.listSessions().map((s) => [s.name, s.parent, s.folded])).toEqual([
      ['a', null, true],
      ['a1', a, false],
    ]);
  });
});

describe('treeOrder', () => {
  it('puts each session before its descendants, siblings in list order; unknown parents make top-level sessions', () => {
    const parents: Record<string, string | null> = { a: null, b: null, a1: 'a', a2: 'a', a1x: 'a1', o: 'gone' };
    const parentOf = (id: string): string | null => parents[id] ?? null;
    expect(treeOrder(['a1x', 'b', 'a2', 'a', 'o', 'a1'], parentOf)).toEqual(['b', 'a', 'a2', 'a1', 'a1x', 'o']);
    expect(treeOrder([], parentOf)).toEqual([]);
  });

  it('appends sessions on a parent cycle at the end instead of losing them', () => {
    const parents: Record<string, string> = { x: 'y', y: 'x' };
    expect(treeOrder(['t', 'x', 'y'], (id) => parents[id] ?? null)).toEqual(['t', 'x', 'y']);
  });
});
