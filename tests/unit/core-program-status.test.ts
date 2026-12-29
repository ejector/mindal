// A session's status follows what its program states (OSC 7501): the wiring of `ProgramStatus`
// (its rules: program-status.test.ts) over a core with a fake PTY backend.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Session, StatusState } from '../../src/core/protocol';
import type { Disposable, PtyBackend, PtyExit, PtyProcess } from '../../src/core/pty-backend';

const JOB_STOP = 128 + osConstants.signals.SIGTSTP;

class FakePty implements PtyProcess {
  readonly pid = 4242;
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  write(): void {}
  resize(): void {}
  onData(listener: (data: string) => void): Disposable {
    this.dataListeners.push(listener);
    return { dispose: () => {} };
  }
  onExit(listener: (exit: PtyExit) => void): Disposable {
    this.exitListeners.push(listener);
    return { dispose: () => {} };
  }
  kill(): void {
    this.exit(129);
  }
  exit(exitCode: number): void {
    for (const l of this.exitListeners.splice(0)) l({ exitCode });
  }
  output(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** One session of a core: what its shell and program print, each waited for until it is parsed. */
class Terminal {
  /** The statuses of its `session.status` events. */
  readonly statuses: StatusState[] = [];
  constructor(
    readonly core: Core,
    readonly id: string,
    readonly pty: FakePty,
    /** Every PTY the core spawned. */
    readonly ptys: readonly FakePty[],
  ) {
    core.model.subscribe((m) => {
      if (m.event === 'session.status' && m.data.id === id) this.statuses.push(m.data.status.state);
    });
  }
  get status(): StatusState {
    return this.core.model.getSession(this.id)!.status.state;
  }
  get reported(): StatusState | null {
    return this.core.model.getReported(this.id);
  }
  async print(data: string): Promise<void> {
    this.pty.output(data);
    await this.core.host.get(this.id)!.flush();
  }
  /** The shell runs a line it announces (OSC 633 E with the nonce), or one it does not. */
  run(line: string | null): Promise<void> {
    const mark = line === null ? '' : `\x1b]633;E;${line};${this.core.host.get(this.id)!.nonce}\x07`;
    return this.print(`${mark}\x1b]133;C\x07`);
  }
  end(exitCode = 0): Promise<void> {
    return this.print(`\x1b]133;D;${exitCode};${this.core.host.get(this.id)!.nonce}\x07\x1b]133;A\x07$ `);
  }
  state(state: string, app = 'claude-code'): Promise<void> {
    return this.print(`\x1b]7501;state=${state}:app=${app}\x07`);
  }
}

async function setup(exec?: string): Promise<Terminal> {
  const root = mkdtempSync(join(tmpdir(), 'mindal-stated-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const ptys: FakePty[] = [];
  const backend: PtyBackend = {
    spawn: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
  };
  const core = await startCore({
    dataDir: join(root, 'data'),
    home,
    backend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  let session = core.model.listSessions(undefined)[0]!;
  if (exec !== undefined) {
    session = (await core.dispatch('session.create', { workspace: session.workspace, exec })) as Session;
    await core.host.get(session.id)!.whenSpawned();
  }
  return new Terminal(core, session.id, ptys.at(-1)!, ptys);
}

describe('the status a program states', () => {
  it('sets the status: a stopped turn, an approval that keeps the message, the end of a turn', async () => {
    const t = await setup();
    await t.run('claude');
    await t.state('idle');
    expect(t.statuses).toEqual([]);
    await t.state('working');
    await t.core.dispatch('session.setStatus', { session: t.id, state: 'working', msg: 'editing' });
    await t.state('blocked');
    await t.state('working');
    expect(t.core.model.getSession(t.id)!.status).toMatchObject({ state: 'working', msg: 'editing' });
    await t.state('idle');
    expect(t.core.model.getSession(t.id)!.status).toMatchObject({ state: 'idle', msg: null });
    expect(t.reported).toBe('idle');
    await t.state('working');
    await t.state('done');
    await t.state('idle');
    expect([t.status, t.reported]).toEqual(['idle', 'done']);
    expect(t.statuses).toEqual(['working', 'working', 'blocked', 'working', 'idle', 'working', 'done', 'idle']);
  });

  it('another program changes nothing', async () => {
    const t = await setup();
    await t.run('make');
    for (const state of ['working', 'blocked', 'done', 'error', 'clear']) await t.state(state, 'make');
    await t.print('\x1b]7501;state=working\x07');
    expect([t.statuses, t.reported]).toEqual([[], null]);
  });

  it('the end of the command line takes back working and blocked, and leaves done', async () => {
    const t = await setup();
    for (const state of ['working', 'blocked']) {
      await t.run('claude');
      await t.state(state);
      // Marks a program prints end no line.
      await t.print('\x1b]133;D;0\x07\x1b]133;A\x07');
      expect(t.status).toBe(state);
      await t.end(137);
      expect([t.status, t.reported]).toEqual(['idle', 'idle']);
    }
    await t.run('claude');
    await t.state('working');
    await t.state('done');
    await t.end();
    expect([t.status, t.reported]).toEqual(['done', 'done']);
    // The ended program's records are gone: the next one's `idle` is no news.
    await t.run('claude');
    await t.state('idle');
    expect(t.status).toBe('done');
  });

  it("Codex's clear waits for the end where the shell or the exec session shows one, else it ends the turn", async () => {
    const announced = await setup();
    await announced.run('codex');
    const exec = await setup('codex');
    const unknown = await setup();
    await unknown.run(null);
    for (const t of [announced, exec, unknown]) {
      await t.state('working', 'codex');
      await t.state('clear', 'codex');
    }
    expect([announced.status, exec.status, unknown.status]).toEqual(['working', 'working', 'idle']);
    await announced.end();
    expect(announced.status).toBe('idle');
    // The line is over: the end of what runs next is not known from it.
    await announced.run(null);
    await announced.state('working', 'codex');
    await announced.state('clear', 'codex');
    expect(announced.status).toBe('idle');
  });

  it('Ctrl+Z keeps the status, and fg brings the stated one back, also after other lines', async () => {
    const t = await setup();
    await t.run('claude');
    await t.state('working');
    await t.end(JOB_STOP);
    expect(t.status).toBe('working');
    for (const line of ['ls', 'jobs']) {
      await t.run(line);
      await t.end();
    }
    expect(t.statuses).toEqual(['working']);
    // Another agent's turn in between.
    await t.run('codex');
    await t.state('working', 'codex');
    await t.state('done', 'codex');
    await t.end();
    expect(t.status).toBe('done');
    await t.run('fg');
    expect(t.status).toBe('working');
    // Stopped and resumed again: the turn is still the same one.
    await t.end(JOB_STOP);
    await t.run('%1');
    await t.state('idle');
    expect([t.status, t.reported]).toEqual(['idle', 'idle']);
  });

  it('the end of a resumed job ends its turn; fg for no such job, jobs and bg leave the stopped one', async () => {
    const t = await setup();
    await t.run('claude');
    await t.state('blocked');
    await t.end(JOB_STOP);
    await t.run('fg %9');
    await t.end(1);
    for (const line of ['jobs', 'bg %9']) {
      await t.run(line);
      await t.end(1);
    }
    expect(t.status).toBe('blocked');
    await t.run('fg');
    await t.end(0);
    expect([t.status, t.reported]).toEqual(['idle', 'idle']);
  });

  it('an editor and an agent stopped in one shell: the end of the editor leaves the agent its status', async () => {
    const t = await setup();
    await t.run('vim notes');
    await t.end(JOB_STOP);
    await t.run('claude');
    await t.state('working');
    await t.end(JOB_STOP);
    await t.run('fg %1');
    await t.end();
    await t.run('fg');
    expect([t.status, t.statuses]).toEqual(['working', ['working']]);
    await t.state('done');
    expect(t.status).toBe('done');
    // Stopped after the agent, the editor is the current job: nothing is known of the agent then.
    await t.state('working');
    await t.end(JOB_STOP);
    await t.run('vim notes');
    await t.end(JOB_STOP);
    for (const line of ['fg', '%claude']) {
      await t.run(line);
      expect(t.status).toBe('working');
      if (line === 'fg') await t.end();
    }
    await t.core.dispatch('session.setStatus', { session: t.id, state: 'done', hook: true });
    await t.state('done');
    expect([t.status, t.reported]).toEqual(['done', 'done']);
  });

  it('the end of a jobs line is the end of no program', async () => {
    const t = await setup();
    await t.run('jobs');
    await t.state('working');
    await t.end();
    expect(t.status).toBe('working');
  });

  it('the exit of the process takes working back before the session is exited', async () => {
    for (const t of [await setup(), await setup('claude')]) {
      await t.state('working');
      const seen: string[] = [];
      t.core.model.subscribe((m) => {
        if (m.event === 'session.status' || m.event === 'session.exited') seen.push(`${m.data.state} ${m.data.status.state}`);
      });
      t.pty.exit(1);
      expect(seen).toEqual(['running idle', 'exited idle']);
      expect(t.reported).toBe('idle');
    }
  });

  it('a session closed in mid-turn is forgotten: nothing is set, and a reopened one starts clean', async () => {
    const t = await setup();
    await t.run('claude');
    await t.state('working');
    await t.core.dispatch('session.close', { session: t.id });
    expect(t.statuses).toEqual(['working']);
    const reopened = (await t.core.dispatch('session.reopen', {})) as Session;
    expect(reopened.id).toBe(t.id);
    const again = new Terminal(t.core, t.id, t.ptys.at(-1)!, t.ptys);
    // Still an open turn, it would be a stopped one now.
    await again.state('idle');
    expect([again.statuses, again.reported]).toEqual([[], null]);
  });
});

describe("a hook's report", () => {
  const hook = (t: Terminal, state: string, extra: Record<string, unknown> = {}) =>
    t.core.dispatch('session.setStatus', { session: t.id, state, hook: true, keepMsg: true, ...extra }) as Promise<Session>;

  it('applies while the session states nothing', async () => {
    const t = await setup();
    for (const state of ['working', 'blocked', 'done', 'error', 'idle']) expect((await hook(t, state)).status.state).toBe(state);
    // Another program's reports leave the hooks alone.
    await t.state('working', 'make');
    expect((await hook(t, 'done', { shellsLeft: true })).status.state).toBe('done');
  });

  it('that contradicts the stated status gives the session unchanged, without an event', async () => {
    const t = await setup();
    await t.state('working');
    await t.core.dispatch('session.setStatus', { session: t.id, state: 'working', msg: 'editing' });
    const before = t.statuses.length;
    for (const state of ['blocked', 'done', 'idle']) {
      expect(await hook(t, state)).toEqual(t.core.model.getSession(t.id));
    }
    expect(t.core.model.getSession(t.id)!.status).toMatchObject({ state: 'working', msg: 'editing' });
    expect([t.statuses.length, t.reported]).toEqual([before, 'working']);
    expect((await hook(t, 'error')).status).toMatchObject({ state: 'error', msg: 'editing' });
  });

  it('is told from an own report, which always applies and changes nothing of what is stated', async () => {
    const t = await setup();
    await t.state('working');
    await t.core.dispatch('session.setStatus', { session: t.id, state: 'done' });
    expect(t.status).toBe('done');
    // The turn is still open.
    await t.state('idle');
    expect([t.status, t.reported]).toEqual(['idle', 'idle']);
  });

  it('with shellsLeft makes the turn done at the next stated working', async () => {
    const t = await setup();
    await t.state('working');
    expect((await hook(t, 'done', { shellsLeft: true })).status.state).toBe('working');
    await t.state('working');
    expect([t.status, t.reported]).toEqual(['done', 'done']);
    // A new prompt while the shell runs.
    await t.state('working');
    expect(t.status).toBe('done');
    expect((await hook(t, 'working', { keepMsg: undefined })).status).toMatchObject({ state: 'working', msg: null });
  });

  it('refuses a hook or shellsLeft that is not a boolean, and an unknown state', async () => {
    const t = await setup();
    await t.state('working');
    for (const extra of [{ hook: 'yes' }, { hook: null }, { shellsLeft: 1 }, { hook: false, shellsLeft: 'x' }]) {
      await expect(hook(t, 'working', extra)).rejects.toMatchObject({ code: 'invalid_params' });
    }
    await expect(hook(t, 'busy')).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(hook(t, 'done', { session: 's_gone' })).rejects.toMatchObject({ code: 'not_found' });
  });
});
