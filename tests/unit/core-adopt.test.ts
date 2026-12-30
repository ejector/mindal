// Sessions that go on after Mindal is gone, over a core with a fake backend: a second core on the
// same data folder and the same processes takes them on as they are. The same with real processes is
// in `tests/integration/live-sessions.test.ts`.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForSession } from '../../src/core/api-server';
import { startCore, type Core, type CoreOptions } from '../../src/core/core';
import type { EventMessage, Session, SessionId, Workspace } from '../../src/core/protocol';
import { FakeBackend, type FakeProcess } from '../fake-backend';

const CLAUDE_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const RESTORE_ON = 'restore:\n  enabled: true\n';
const EXITED_LINE = /\[Session exited \(code \d+\)\]/g;

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A data folder with its processes, on which one core after the other runs. */
class Machine {
  readonly backend = new FakeBackend();
  readonly root = mkdtempSync(join(tmpdir(), 'mindal-adopt-'));
  readonly home = join(this.root, 'home');
  readonly dataDir = join(this.root, 'data');
  core!: Core;

  constructor(settings = '') {
    roots.push(this.root);
    mkdirSync(this.home);
    mkdirSync(this.dataDir);
    if (settings) writeFileSync(join(this.dataDir, 'settings.yaml'), settings);
  }

  async start(options: Partial<CoreOptions> = {}): Promise<Core> {
    const { backend, home, dataDir } = this;
    this.core = await startCore({
      dataDir, home, backend, shellOverride: '/bin/bash', shellEnv: {}, loginEnv: {}, snapshotIntervalMs: 60_000, saveDebounceMs: 0,
      processTable: { read: async () => [], readFresh: async () => [], clear: () => {} },
      host: { killGraceMs: 10, readyQuietMs: 20, promptSettleMs: 5, platform: 'linux' },
      ...options,
    });
    cores.push(this.core);
    return this.core;
  }

  /** The core is killed: what it has not saved is lost, and it does nothing any more. */
  kill(): void {
    this.backend.killMindal();
    this.core.persistence.dispose();
    cores.splice(cores.indexOf(this.core), 1);
  }

  /** Kills the core once what was done is with the processes and on the disk, and starts another. */
  async restart(options: Partial<CoreOptions> = {}): Promise<Core> {
    await vi.waitFor(() => expect(this.saved().sessions.map((s) => s.id)).toEqual(this.core.model.listSessions().map((s) => s.id)));
    await turn();
    this.kill();
    return this.start(options);
  }

  async quit(...how: Parameters<Core['shutdown']>): Promise<void> {
    cores.splice(cores.indexOf(this.core), 1);
    await this.core.shutdown(...how);
  }

  saved(): { sessions: Session[]; workspaces: Workspace[] } {
    return JSON.parse(readFileSync(join(this.dataDir, 'state.json'), 'utf8'));
  }

  call<T = Session>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.core.dispatch(method, params) as Promise<T>;
  }

  async open(params: Record<string, unknown> = {}): Promise<{ id: SessionId; program: FakeProcess }> {
    const { id } = await this.call('session.create', { workspace: 'default', ...params });
    await this.core.host.get(id)!.whenSpawned();
    return { id, program: this.backend.processOf(id)! };
  }

  get(id: SessionId): Session {
    return this.core.model.getSession(id)!;
  }

  async read(id: SessionId): Promise<string> {
    return (await this.call<{ text: string }>('session.read', { session: id })).text;
  }

  first(): { id: SessionId; program: FakeProcess } {
    const { id } = this.core.model.listSessions()[0]!;
    return { id, program: this.backend.processOf(id)! };
  }
}

/** Everything that was put off for a moment is done. */
const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** What everybody sees of a session, without what a session's end changes. */
const shown = (machine: Machine, id: SessionId): Session => machine.get(id);

describe('a session whose process went on without Mindal', () => {
  it('is shown as it was: screen, title, folder, status, message, bar, lock, split and running command', async () => {
    const machine = new Machine(RESTORE_ON);
    await machine.start();
    const first = machine.first();
    const helper = await machine.open({ owner: first.id, parent: first.id, name: 'helper' });
    await machine.open({ splitOf: first.id, name: 'pane' });
    await helper.program.run('claude --model opus "task"', machine.home);
    await helper.program.output('\x1b]0;the title\x07some output\r\n');
    const report = { session: helper.id, runId: machine.core.host.get(helper.id)!.runId };
    await machine.call('session.setStatus', { ...report, state: 'done', msg: 'tests pass' });
    await machine.call('session.setBar', { ...report, items: [{ type: 'text', text: 'Max' }], memo: { limits: [1] }, claudeSession: CLAUDE_ID });
    const before = [first.id, helper.id].map((id) => shown(machine, id));
    const text = await machine.read(helper.id);
    const started = machine.backend.started.length;

    const core = await machine.restart();
    expect([first.id, helper.id].map((id) => shown(machine, id))).toEqual(before);
    expect(before[1]).toMatchObject({ title: 'the title', cwd: machine.home, userInput: 'locked', status: { state: 'done', msg: 'tests pass' } });
    expect(before[0]!.split).not.toBeNull();
    expect(await machine.read(helper.id)).toBe(text);
    // Nothing was started or typed, and no line of Mindal's was added.
    await core.whenRestored();
    expect(machine.backend.started).toHaveLength(started);
    expect([helper.program.written, helper.program.printed]).toEqual([[], []]);
    // An agent that waits for what was reported before gets it at once, and its reports are taken.
    expect(await waitForSession(core.model, { session: helper.id, statuses: ['done'] })).toEqual({ status: 'done' });
    expect(await machine.call('session.getBar', report)).toEqual({ items: [{ type: 'text', text: 'Max' }], memo: { limits: [1] } });
    await machine.call('session.setStatus', { ...report, state: 'working' });
    expect(machine.get(helper.id).status.state).toBe('working');
    // The line still runs: it is what a restart types again, until it ends.
    helper.program.foreground = undefined;
    expect(await core.runningPrograms([helper.id])).toEqual(new Map([[helper.id, '']]));
    expect(machine.core.model.restoreLineOf(helper.id)?.line).toBe('claude --model opus "task"');
    expect(machine.core.model.claudeSessionOf(helper.id)).toBe(CLAUDE_ID);
    await helper.program.endLine(0);
    expect(machine.core.model.restoreLineOf(helper.id)).toBeNull();
    // It takes input at once.
    await machine.call('session.write', { session: helper.id, text: 'ls' });
    expect(helper.program.written).toEqual(['ls']);
  });

  it('catches up with what happened meanwhile, and shows an exit from that time once', async () => {
    const machine = new Machine(RESTORE_ON);
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open();
    await other.program.run('claude', machine.home);
    await machine.restart();
    expect(machine.core.model.restoreLineOf(other.id)?.line).toBe('claude');
    machine.kill();
    await program.output('last words\x1b]0;last title\x07\r\n');
    await program.exit(3);
    await other.program.endLine(0);
    await other.program.run('vim', '/elsewhere');
    await machine.start();
    expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: 3, title: 'last title' });
    expect(machine.get(other.id)).toMatchObject({ state: 'running', cwd: '/elsewhere' });
    expect(machine.core.model.restoreLineOf(other.id)).toBeNull();
    expect(await waitForSession(machine.core.model, { session: id, exit: true })).toEqual({ exitCode: 3 });
    expect(await machine.read(id)).toMatch(/last words\n\n\[Session exited \(code 3\)\]$/);
    // And again: it is shown already.
    const events: EventMessage[] = [];
    await machine.restart();
    machine.core.model.subscribe((event) => events.push(event));
    await turn();
    expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: 3, title: 'last title' });
    expect((await machine.read(id)).match(EXITED_LINE)).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('keeps the status that the user has seen apart from the one that was reported', async () => {
    const machine = new Machine();
    await machine.start();
    const { id } = machine.first();
    await machine.call('session.setStatus', { session: id, state: 'done' });
    await machine.call('session.markSeen', { session: id });
    const core = await machine.restart();
    expect(machine.get(id).status.state).toBe('idle');
    expect(await waitForSession(core.model, { session: id, statuses: ['done'] })).toEqual({ status: 'done' });
    // The next input of an agent makes it old, after a restart too.
    await machine.call('session.press', { session: id, key: 'enter' });
    expect((await machine.restart()).model.getReported(id)).toBeNull();
  });

  it('keeps the size that the window gave it', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    machine.core.host.get(id)!.resize(77, 22);
    const core = await machine.restart();
    const hosted = core.host.get(id)!;
    expect([hosted.cols, hosted.rows, program.sizes]).toEqual([77, 22, [[77, 22]]]);
  });

  it('resets a session that showed a background Claude session when its command ends', async () => {
    const machine = new Machine();
    const job = 'abcdef01';
    const start = (): Promise<Core> => {
      const table = async () => machine.backend.started.map((p, i) => ({ pid: 9000 + i, ppid: p.programPid!, commandLine: `claude attach ${job}` }));
      return machine.start({ processTable: { read: table, readFresh: table, clear: () => {} } });
    };
    await start();
    const { id, program } = machine.first();
    await program.run(`claude attach ${job}`, machine.home);
    program.foreground = 'claude';
    expect(await machine.call('session.route', { background: true, jobId: job })).toEqual({ sessions: [id] });
    await machine.call('session.setStatus', { session: id, background: true, jobId: job, state: 'working' });
    await turn();
    machine.kill();
    await start();
    expect(machine.get(id).status.state).toBe('working');
    // Its reports still count without another question for its sessions.
    await machine.call('session.setStatus', { session: id, background: true, jobId: job, state: 'blocked' });
    expect(machine.get(id).status.state).toBe('blocked');
    await program.endLine(0);
    expect(machine.get(id).status.state).toBe('idle');
  });

  it('goes on beside a session whose process died, which is restored', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const dead = await machine.open();
    await dead.program.output('old output\r\n');
    await machine.core.saveSnapshots();
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(2));
    machine.kill();
    await dead.program.die();
    await machine.start();
    await machine.core.host.get(dead.id)!.whenSpawned();
    expect(await machine.read(dead.id)).toMatch(/^old output\n\n── restarted · /);
    expect(machine.backend.processOf(dead.id)).not.toBe(dead.program);
    expect([machine.backend.processOf(id), program.printed]).toEqual([program, []]);
  });

  it('that had ended stays as it is, also when it was restored without a program', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    await program.output('output\r\n');
    await program.exit(5);
    // A quit ends its process; the next start shows it with one that has no program.
    await machine.quit();
    await machine.start();
    const text = await machine.read(id);
    expect(text).toMatch(/Session exited: the app was restarted$/);
    await machine.restart();
    expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: 5 });
    expect(await machine.read(id)).toBe(text);
  });
});

describe('a signal', () => {
  it('leaves the running programs, and ends the processes of the sessions that have ended', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const over = await machine.open();
    await over.program.exit(0);
    await program.output('before\r\n');
    await machine.quit('leave');
    expect([program.isRunning, program.isConnected, over.program.ended]).toEqual([true, false, true]);
    await program.output('meanwhile\r\n');
    await machine.start();
    expect(await machine.read(id)).toBe('before\nmeanwhile');
    expect(machine.get(over.id)).toMatchObject({ state: 'exited', exitCode: 0 });
  });
});

describe('a process that nobody wants', () => {
  it('is ended when its session was closed, or was about to be ended by a quit', async () => {
    const machine = new Machine();
    await machine.start({ host: { killGraceMs: 1_000 } });
    const { id, program } = machine.first();
    const closed = await machine.open();
    for (const p of [program, closed.program]) p.ignoresSignals = true;
    // Mindal is killed in the grace period.
    void machine.call('session.close', { session: closed.id });
    void machine.core.host.dispose();
    await vi.waitFor(() => expect(machine.saved().sessions.map((s) => s.id)).toEqual([id]));
    await turn();
    machine.kill();
    await machine.start();
    await machine.core.host.get(id)!.whenSpawned();
    await vi.waitFor(() => expect([program.ended, closed.program.ended]).toEqual([true, true]));
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual([id]);
    expect(await machine.read(id)).toMatch(/── restarted · /);
  });
});

describe('a process whose session the saved state does not know', () => {
  it('comes back as a session in the first workspace', async () => {
    const machine = new Machine();
    await machine.start({ saveDebounceMs: 60_000 });
    const { id } = machine.first();
    const late = await machine.open({ name: 'worker', exec: 'npm run dev', owner: id, parent: id });
    await machine.call('session.setStatus', { session: late.id, state: 'working', msg: 'half done' });
    await turn();
    machine.kill();
    await machine.start();
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual([id, late.id]);
    expect(machine.get(late.id)).toMatchObject({
      name: 'worker', mode: 'exec', exec: 'npm run dev', state: 'running', parent: null, owner: 'user', userInput: 'unlocked', status: { state: 'working', msg: 'half done' },
    });
    expect(machine.saved().sessions.map((s) => s.id)).toEqual([id, late.id]);
  });

  it('comes back when the whole state was lost, without another shell beside it', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open({ name: 'shell-2' });
    await machine.open({ name: 'over' }).then((over) => over.program.exit(2));
    await program.run('vim', '/w');
    await turn();
    machine.kill();
    writeFileSync(join(machine.dataDir, 'state.json'), 'broken');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await machine.start();
    const sessions = machine.core.model.listSessions();
    expect(sessions.map((s) => s.id).slice(0, 2).sort()).toEqual([id, other.id].sort());
    expect(sessions.map((s) => [s.name, s.state, s.exitCode])).toEqual([['shell', 'running', null], ['shell-2', 'running', null], ['over', 'exited', 2]]);
    expect(machine.get(id).cwd).toBe('/w');
    expect(machine.backend.started).toHaveLength(3);
  });

  it('is let alone when it cannot be used', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    machine.kill();
    rmSync(join(machine.dataDir, 'state.json'));
    machine.backend.silent.add(id);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await machine.start();
    await machine.quit();
    expect(program.isRunning).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe('a process that does not answer', () => {
  it('leaves its session with the saved history and the reason; only a close ends it', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open();
    await other.program.output('fine');
    await program.output('saved output');
    await machine.core.saveSnapshots();
    machine.backend.silent.add(id);
    await machine.restart();
    expect(await machine.read(id)).toMatch(/^saved output\nmindal: its process does not answer\. Its program may still be running: /);
    expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: null });
    expect(await machine.read(other.id)).toBe('fine');
    // A quit does not touch it, and it goes on when it answers again.
    await machine.quit();
    expect(program.isRunning).toBe(true);
    machine.backend.silent.clear();
    await machine.start();
    expect(machine.get(id).state).toBe('running');
    machine.backend.silent.add(id);
    await machine.restart();
    await machine.call('session.close', { session: id });
    await vi.waitFor(() => expect(program.isRunning).toBe(false));
  });

  it('holds up neither the start nor the others, and its session goes on when it answers', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open();
    await program.output('output');
    await machine.call('session.setStatus', { session: id, state: 'blocked' });
    await turn();
    machine.kill();
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    await machine.start();
    const events: string[] = [];
    machine.core.model.subscribe(({ event }) => events.push(event));
    expect(await machine.read(other.id)).toBe('');
    // What is asked or set now waits, and what the window gives it arrives.
    const hosted = machine.core.host.get(id)!;
    const dropped = vi.fn();
    hosted.onOutput(() => {}, dropped);
    hosted.resize(90, 20);
    hosted.input('typed');
    const reading = machine.read(id);
    const waiting = waitForSession(machine.core.model, { session: id, statuses: ['blocked'] });
    const setting = machine.call('session.setStatus', { session: id, state: 'working' });
    await turn();
    expect([events, dropped.mock.calls.length]).toEqual([[], 0]);
    answer();
    expect(await reading).toBe('output');
    expect(await waiting).toEqual({ status: 'blocked' });
    await setting;
    expect(events).toEqual(['session.updated', 'session.status', 'session.status']);
    expect(machine.get(id).status.state).toBe('working');
    expect([dropped.mock.calls.length, program.written, program.sizes]).toEqual([1, ['typed'], [[90, 20]]]);
  });

  it('is ended when its session was closed before it answered', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    await program.output('output');
    await machine.core.saveSnapshots();
    await turn();
    machine.kill();
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    await machine.start();
    await machine.call('session.close', { session: id });
    const reopened = machine.call('session.reopen', { session: id });
    answer();
    await reopened;
    await machine.core.host.get(id)!.whenSpawned();
    expect(program.ended).toBe(true);
    expect(await machine.read(id)).toMatch(/^output\n── reopened · /);
  });
});

describe('a start that goes wrong', () => {
  it('asks for every saved session when nobody can tell which processes are there', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    machine.backend.findError = new Error('Cannot tell which sessions are still running: EACCES');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const core = await machine.restart();
    expect(core.leftoversError).toBe('Cannot tell which sessions are still running: EACCES');
    expect([machine.get(id).state, machine.backend.processOf(id)]).toEqual(['running', program]);
  });

  it('leaves the programs that it found, and ends those that it started', async () => {
    const machine = new Machine();
    await machine.start();
    const { program } = machine.first();
    const dead = await machine.open();
    const over = await machine.open();
    await over.program.exit(0);
    await turn();
    machine.kill();
    await dead.program.die();
    // A folder where the temp file must go: the state cannot be saved.
    const obstacle = join(machine.dataDir, `state.json.${process.pid}.tmp`);
    mkdirSync(obstacle);
    await expect(machine.start()).rejects.toThrow();
    cores.splice(0);
    expect(machine.backend.started.map((p) => [p.isConnected, p.ended])).toEqual([[false, false], [false, true], [false, false], [false, true]]);
    expect(program.signals).toEqual([]);
    rmSync(obstacle, { recursive: true });
    await machine.start();
    expect(program.isConnected).toBe(true);
  });
});

describe('the note of another version', () => {
  it('may lack or misspell anything, and keeps the fields that this one does not know', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open();
    await turn();
    machine.kill();
    program.note = { later: { a: 1 }, status: { state: 'thinking', msg: 1 }, bar: [{ type: 'hologram' }], commands: 'none', exited: 0, restoreLine: ['x'] };
    other.program.note = 'nothing';
    await machine.start();
    for (const session of [id, other.id]) expect(machine.get(session)).toMatchObject({ state: 'running', bar: [], status: { state: 'idle', msg: null } });
    await machine.call('session.setStatus', { session: id, state: 'done' });
    await vi.waitFor(() => expect(program.note).toMatchObject({ later: { a: 1 }, status: { state: 'done' }, reported: 'done' }));
  });
});

describe('restore.enabled: false', () => {
  it('keeps the line of a session that goes on out of state.json', async () => {
    const machine = new Machine(RESTORE_ON);
    await machine.start();
    const { id, program } = machine.first();
    await program.run('TOKEN=x claude', machine.home);
    await vi.waitFor(() => expect(readFileSync(join(machine.dataDir, 'state.json'), 'utf8')).toContain('TOKEN'));
    machine.kill();
    writeFileSync(join(machine.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    await machine.start();
    expect(machine.core.model.restoreLineOf(id)).toBeNull();
    expect(readFileSync(join(machine.dataDir, 'state.json'), 'utf8')).not.toContain('TOKEN');
  });
});
