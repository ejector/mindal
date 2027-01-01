// `session.route`: the Mindal sessions a Claude Code hook or status line report applies to, over a
// core with a fake PTY backend and a fake process table.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { ProcessEntry, ProcessTableReader } from '../../src/core/process-table';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import type { Session } from '../../src/core/protocol';

const UUID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
const JOB = '9cb27d19';
const OTHER_JOB = 'abcdef01';

class FakePty implements PtyProcess {
  foregroundName: string | null | undefined = null;
  /** How many times `foreground()` was called. */
  foregroundCalls = 0;
  /** While set, `foreground()` waits for it (a slow foreground check). */
  foregroundGate: Promise<void> | null = null;
  private dataListeners: Array<(data: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  constructor(
    readonly pid: number,
    readonly options: PtySpawnOptions,
  ) {}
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
    this.exit(0);
  }
  /** The options of the last `foreground()` call. */
  foregroundOptions: { cached?: boolean } | undefined;
  async foreground(options?: { cached?: boolean }): Promise<string | null | undefined> {
    this.foregroundCalls++;
    this.foregroundOptions = options;
    if (this.foregroundGate) await this.foregroundGate;
    return this.foregroundName;
  }
  print(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
  exit(exitCode: number): void {
    for (const l of this.exitListeners.splice(0)) l({ exitCode });
  }
}

class FakeBackend implements PtyBackend {
  readonly spawned: FakePty[] = [];
  foregroundClears = 0;
  clearForegroundCache(): void {
    this.foregroundClears++;
  }
  private nextPid = 1000;
  spawn(options: PtySpawnOptions): PtyProcess {
    const p = new FakePty(this.nextPid++, options);
    this.spawned.push(p);
    return p;
  }
  last(): FakePty {
    return this.spawned[this.spawned.length - 1]!;
  }
}

class FakeTable implements ProcessTableReader {
  rows: ProcessEntry[] | null = [];
  /** When set, a fresh read (`readFresh`) gives these rows instead of `rows`. */
  freshRows: ProcessEntry[] | null | undefined = undefined;
  reads = 0;
  freshReads = 0;
  clears = 0;
  /** While set, `read()` waits for it and then gives the rows it had when called (a read in flight). */
  readGate: Promise<void> | null = null;
  async read(): Promise<ProcessEntry[] | null> {
    this.reads++;
    const rows = this.rows;
    if (this.readGate) await this.readGate;
    return rows;
  }
  async readFresh(): Promise<ProcessEntry[] | null> {
    this.freshReads++;
    return this.freshRows !== undefined ? this.freshRows : this.rows;
  }
  clear(): void {
    this.clears++;
  }
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(routedCheckMs = 60_000) {
  const root = mkdtempSync(join(tmpdir(), 'mindal-route-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const backend = new FakeBackend();
  const table = new FakeTable();
  const core = await startCore({
    dataDir: join(root, 'data'),
    home,
    backend,
    processTable: table,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    routedCheckMs,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  const first = core.model.listSessions(undefined)[0]!;
  return { core, backend, table, first, firstPty: backend.spawned[0]! };
}

const route = (core: Core, params: Record<string, unknown>) => core.dispatch('session.route', params) as Promise<{ sessions: string[] }>;

describe('run ids and session.route without background', () => {
  it('drops a setStatus/getBar/setBar whose run id is not the current one, before resolving its session', async () => {
    const { core, first } = await setup();
    const stale = { session: first.id, runId: 'deadbeefdeadbeef' };
    expect(await core.dispatch('session.setStatus', { ...stale, state: 'working' })).toEqual({ skipped: true });
    expect(await core.dispatch('session.setBar', { ...stale, items: [{ type: 'text', text: 'x' }] })).toEqual({ skipped: true });
    expect(await core.dispatch('session.getBar', { ...stale })).toEqual({ skipped: true });
    expect(await core.dispatch('session.setStatus', { session: 's_gone', runId: 'deadbeefdeadbeef', state: 'working' })).toEqual({ skipped: true });
    expect(core.model.getSession(first.id)?.status.state).toBe('idle');
    expect(core.model.getSession(first.id)?.bar).toEqual([]);
    await core.dispatch('session.setStatus', { session: first.id, runId: core.runId, state: 'working' });
    expect(core.model.getSession(first.id)?.status.state).toBe('working');
    await expect(core.dispatch('session.setStatus', { session: 's_gone', runId: core.runId, state: 'working' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(core.dispatch('session.getBar', { session: first.id, runId: 5 })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('session.route is for background reports only', async () => {
    const { core, table, first } = await setup();
    await expect(route(core, { session: first.id })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(route(core, { session: first.id, runId: core.runId })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(route(core, { session: first.id, background: false, claudeSession: UUID })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(route(core, { background: 'yes', claudeSession: UUID })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(table.reads).toBe(0);
  });
});

describe('session.route (background)', () => {
  it('needs the Claude session or its job id', async () => {
    const { core, table } = await setup();
    await expect(route(core, { background: true })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(route(core, { background: true, jobId: 7 })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(table.reads).toBe(0);
  });

  it('routes to the sessions with a running attach client, by job id, UUID or prefix, never by the named session', async () => {
    const { core, backend, table, first, firstPty } = await setup();
    const second = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    const secondPty = backend.last();
    const third = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    const thirdPty = backend.last();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: secondPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: secondPty.pid, commandLine: `claude attach ${JOB}` },
      { pid: thirdPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5002, ppid: thirdPty.pid, commandLine: 'claude attach aaaaaaaa' },
    ];
    secondPty.foregroundName = 'claude';
    thirdPty.foregroundName = 'claude';
    const stale = { session: first.id, runId: 'deadbeefdeadbeef' };
    expect(await route(core, { ...stale, background: true, claudeSession: UUID, jobId: JOB })).toEqual({ sessions: [second.id] });
    // Routing may use the backend's cached foreground table (one `ps` per status line tick at most).
    expect(secondPty.foregroundOptions).toEqual({ cached: true });
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [second.id] });
    expect(await route(core, { background: true, claudeSession: UUID })).toEqual({ sessions: [second.id] });

    table.rows[2]!.commandLine = `node /usr/local/bin/claude attach ${UUID.slice(0, 10).toUpperCase()}`;
    expect(await route(core, { background: true, claudeSession: UUID, jobId: JOB })).toEqual({ sessions: [second.id] });
    // A job id alone cannot match a longer UUID prefix.
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [] });
    expect(await route(core, { background: true, claudeSession: 'bbbbbbbb-0000-0000-0000-000000000000' })).toEqual({ sessions: [] });
  });

  it('leaves out sessions whose command has ended (a stale table) and exited sessions', async () => {
    const { core, table, first, firstPty } = await setup();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    const params = { background: true, claudeSession: UUID, jobId: JOB };
    // No shell marks: the PTY's foreground decides.
    firstPty.foregroundName = null;
    expect(await route(core, params)).toEqual({ sessions: [] });
    // Cannot tell, no OSC 133 C seen: the client in the cached table counts (no fresh read).
    firstPty.foregroundName = undefined;
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    firstPty.foregroundName = 'claude';
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    // Where the PTY cannot tell, the marks do: a C seen and then D or A means no command runs.
    firstPty.foregroundName = undefined;
    firstPty.print('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    firstPty.print('\x1b]133;D;0\x07');
    expect(await route(core, params)).toEqual({ sessions: [] });
    firstPty.print('\x1b]133;C\x07');
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    expect(table.freshReads).toBe(0);
    // A shell that sends A and D but no C for the line (pwsh without PSReadLine, a compound-only
    // bash line): the PTY's foreground still decides.
    firstPty.print('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    firstPty.foregroundName = 'claude';
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    firstPty.foregroundName = null;
    expect(await route(core, params)).toEqual({ sessions: [] });
    firstPty.exit(0);
    expect(await route(core, params)).toEqual({ sessions: [] });
  });

  it('routes to a shell that sends only OSC 133 A and D while its foreground is the client', async () => {
    const { core, table, first, firstPty } = await setup();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    const params = { background: true, claudeSession: UUID, jobId: JOB };
    firstPty.print('\x1b]133;D;0\x07\x1b]133;A\x07PS> ');
    firstPty.foregroundName = 'claude';
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
  });

  it('routes by the cached table, with no fresh read, where the PTY cannot tell its foreground and no marks come (Windows: cmd.exe, pwsh without PSReadLine)', async () => {
    const { core, table, first, firstPty } = await setup();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: 'pwsh.exe' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    table.freshRows = [table.rows[0]!];
    firstPty.foregroundName = undefined;
    firstPty.print('\x1b]133;D;0\x07\x1b]133;A\x07PS> ');
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    expect(table.freshReads).toBe(0);
    // The cached table without the client routes nowhere.
    table.rows = [table.rows[0]!];
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [] });
    expect(table.freshReads).toBe(0);
  });

  it('reads no fresh table when the cached one names no session; any command start or end clears the cache', async () => {
    const { core, backend, table, first, firstPty } = await setup();
    const other = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    const otherPty = backend.last();
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell];
    table.freshRows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` }];
    firstPty.foregroundName = 'claude';
    // An unattached job: the cached table decides, no fresh read.
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [] });
    expect(table.freshReads).toBe(0);
    // A command starts or ends in any session (routed or not): the cached table is forgotten.
    const clears = table.clears;
    firstPty.print('\x1b]133;C\x07');
    await core.dispatch('session.read', { session: first.id });
    expect(table.clears).toBe(clears + 1);
    otherPty.print('\x1b]133;C\x07');
    await core.dispatch('session.read', { session: other.id });
    expect(table.clears).toBe(clears + 2);
    otherPty.print('\x1b]133;D;0\x07');
    await core.dispatch('session.read', { session: other.id });
    expect(table.clears).toBe(clears + 3);
    // The backend's cached foreground table too.
    expect(backend.foregroundClears).toBe(3);
    table.rows = table.freshRows;
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    expect(table.freshReads).toBe(0);
  });

  it('routes to an exec session that runs the attach client itself', async () => {
    const { core, backend, table, first } = await setup();
    const exec = (await core.dispatch('session.create', { workspace: first.workspace, exec: `claude attach ${JOB}` })) as Session;
    await expect.poll(() => backend.spawned.length).toBe(2);
    const execPty = backend.last();
    execPty.foregroundName = null;
    table.rows = [{ pid: execPty.pid, ppid: 1, commandLine: `claude attach ${JOB}` }];
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [exec.id] });
  });

  it('routes nowhere when the process table cannot be read', async () => {
    const { core, table } = await setup();
    table.rows = null;
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [] });
  });
});

describe('a routed session after its attach client ends (R9)', () => {
  const BAR = [{ type: 'text', text: 'Max 5x' }];
  const status = (core: Core, id: string) => core.model.getSession(id)?.status.state;
  const bar = (core: Core, id: string) => core.model.getSession(id)?.bar;

  it('goes back to idle with an empty bar when the command ends, and a late routed report changes nothing', async () => {
    const { core, backend, table, first, firstPty } = await setup();
    const other = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    const otherPty = backend.last();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    firstPty.foregroundName = 'claude';
    firstPty.print('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    otherPty.print('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    await core.dispatch('session.setStatus', { session: other.id, state: 'working' });
    await core.dispatch('session.setBar', { session: other.id, items: BAR });
    expect(status(core, first.id)).toBe('working');
    expect(bar(core, first.id)).toEqual(BAR);

    // A command that is not routed ends: nothing changes there.
    otherPty.print('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    // The attach client ends: the shell shows its prompt.
    const clears = table.clears;
    firstPty.foregroundName = null;
    firstPty.print('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await expect.poll(() => status(core, first.id)).toBe('idle');
    expect(bar(core, first.id)).toEqual([]);
    expect(table.clears).toBeGreaterThan(clears);
    expect(status(core, other.id)).toBe('working');
    expect(bar(core, other.id)).toEqual(BAR);

    // A report routed before the end that arrives after it changes nothing.
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('idle');
    expect(bar(core, first.id)).toEqual([]);
    // Reports that are not routed still apply; a later command end resets nothing.
    await core.dispatch('session.setStatus', { session: first.id, state: 'done' });
    firstPty.print('\x1b]133;C\x07\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await core.dispatch('session.read', { session: first.id });
    expect(status(core, first.id)).toBe('done');
  });

  it('sets idle once when the attach client stated its status, and keeps a stated done for session wait', async () => {
    const { core, table, first, firstPty } = await setup();
    const nonce = core.host.get(first.id)!.nonce;
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    const statuses: string[] = [];
    core.model.subscribe((m) => {
      if (m.event === 'session.status') statuses.push(m.data.status.state);
    });
    const states = (...list: string[]): string => list.map((state) => `\x1b]7501;state=${state}:app=claude-code\x07`).join('');
    const attach = async (stated: string): Promise<void> => {
      firstPty.print(`\x1b]133;A\x07$ \x1b]133;B\x07\x1b]633;E;claude attach ${JOB};${nonce}\x07\x1b]133;C\x07${stated}`);
      firstPty.foregroundName = 'claude';
      await core.host.get(first.id)!.flush();
      await route(core, { background: true, jobId: JOB });
      statuses.length = 0;
    };
    const detach = async (stated: string): Promise<void> => {
      firstPty.foregroundName = null;
      firstPty.print(`${stated}\x1b]133;D;0;${nonce}\x07\x1b]133;A\x07$ `);
      await core.host.get(first.id)!.flush();
    };
    const working = { session: first.id, state: 'working', background: true, jobId: JOB };

    // The client is killed in mid-turn, then one says goodbye (`clear`).
    for (const goodbye of ['', states('clear')]) {
      await attach(states('clear', 'working'));
      await core.dispatch('session.setStatus', working);
      await detach(goodbye);
      expect(statuses).toEqual(['working', 'idle']);
      expect(core.model.getReported(first.id)).toBe('idle');
    }

    // The turn is over: the detach takes the `done` off the row, not from a later wait.
    await attach(states('clear', 'working'));
    await core.dispatch('session.setStatus', working);
    await detach(states('done', 'clear'));
    expect(statuses).toEqual(['working', 'done', 'idle']);
    expect(core.model.getReported(first.id)).toBe('done');
  });

  it('goes back to idle with an empty bar also when its only report contradicted what the client states', async () => {
    const { core, table, first, firstPty } = await setup();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    firstPty.foregroundName = 'claude';
    // A `done` that is over already sets nothing, and the status stays another agent's.
    firstPty.print('\x1b]133;C\x07\x1b]7501;state=done:app=claude-code\x07');
    await core.host.get(first.id)!.flush();
    await core.dispatch('session.setStatus', { session: first.id, state: 'error' });
    await core.dispatch('session.setBar', { session: first.id, items: [{ type: 'text', text: 'x' }] });
    await route(core, { background: true, jobId: JOB });
    const late = { session: first.id, state: 'working', hook: true, background: true, jobId: JOB };
    expect(await core.dispatch('session.setStatus', late)).toMatchObject({ id: first.id, status: { state: 'error' } });
    firstPty.foregroundName = null;
    firstPty.print('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await core.host.get(first.id)!.flush();
    expect(core.model.getSession(first.id)).toMatchObject({ status: { state: 'idle' }, bar: [] });
  });

  it('goes back to idle when the attach client ends in a shell without OSC 133 marks', async () => {
    const { core, table, first, firstPty } = await setup(20);
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    // Still attached: the timer's checks change nothing.
    const calls = firstPty.foregroundCalls;
    await expect.poll(() => firstPty.foregroundCalls).toBeGreaterThanOrEqual(calls + 2);
    expect(status(core, first.id)).toBe('working');
    expect(bar(core, first.id)).toEqual(BAR);
    // The client ends; no mark comes, the PTY's foreground is the shell again.
    firstPty.foregroundName = null;
    await expect.poll(() => status(core, first.id)).toBe('idle');
    expect(bar(core, first.id)).toEqual([]);
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('idle');
  });

  it('forgets what an attach client stated when it ends in a shell without OSC 133 marks', async () => {
    const { core, table, first, firstPty } = await setup(20);
    const states = async (...list: string[]): Promise<void> => {
      firstPty.print(list.map((state) => `\x1b]7501;state=${state}:app=claude-code\x07`).join(''));
      await core.host.get(first.id)!.flush();
    };
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await states('clear', 'working');
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    const statuses: string[] = [];
    core.model.subscribe((m) => {
      if (m.event === 'session.status') statuses.push(m.data.status.state);
    });
    // The client is killed: its turn ends once.
    firstPty.foregroundName = null;
    await expect.poll(() => status(core, first.id)).toBe('idle');
    expect(core.model.getReported(first.id)).toBe('idle');
    // A `done` stated first by the next client is an old result.
    await states('done');
    expect(statuses).toEqual(['idle']);
  });

  it('goes back to idle when another program follows the attach client in a shell without OSC 133 marks', async () => {
    const { core, table, first, firstPty } = await setup(20);
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` }];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    // Still attached: the fresh tables show the client, nothing changes.
    const freshReads = table.freshReads;
    await expect.poll(() => table.freshReads).toBeGreaterThanOrEqual(freshReads + 2);
    expect(status(core, first.id)).toBe('working');
    // An unreadable table keeps it.
    table.freshRows = null;
    const nullReads = table.freshReads;
    await expect.poll(() => table.freshReads).toBeGreaterThanOrEqual(nullReads + 2);
    expect(status(core, first.id)).toBe('working');
    // The client ends and `vim` runs in the foreground: the fresh table has no attach client.
    table.freshRows = undefined;
    firstPty.foregroundName = 'vim';
    table.rows = [shell, { pid: 5002, ppid: firstPty.pid, commandLine: 'vim notes.txt' }];
    await expect.poll(() => status(core, first.id)).toBe('idle');
    expect(bar(core, first.id)).toEqual([]);
  });

  it('goes back to idle in a shell without OSC 133 marks when its client detaches and attaches another job', async () => {
    const { core, table, first, firstPty } = await setup(20);
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` }];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    const freshReads = table.freshReads;
    await expect.poll(() => table.freshReads).toBeGreaterThanOrEqual(freshReads + 2);
    expect(status(core, first.id)).toBe('working');
    // The client of JOB ends and an (idle) client of another job runs there: it does not keep JOB's status.
    table.rows = [shell, { pid: 5002, ppid: firstPty.pid, commandLine: `claude attach ${OTHER_JOB}` }];
    await expect.poll(() => status(core, first.id)).toBe('idle');
  });

  it.each([
    ['a client of another job', `claude attach ${OTHER_JOB}`],
    ['a plain claude', '/Users/me/.local/bin/claude --model haiku'],
    ['a plain codex', 'node /usr/local/lib/node_modules/@openai/codex/bin/codex.js'],
  ])("the end of a job's attach client leaves what the next agent stated since: %s", async (_name, commandLine) => {
    const { core, table, first, firstPty } = await setup(20);
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' };
    const states = async (...list: string[]): Promise<void> => {
      firstPty.print(list.map((state) => `\x1b]7501;state=${state}:app=claude-code\x07`).join(''));
      await core.host.get(first.id)!.flush();
    };
    table.rows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` }];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    await states('clear', 'working', 'clear', 'working');
    const statuses: string[] = [];
    core.model.subscribe((m) => {
      if (m.event === 'session.status') statuses.push(m.data.status.state);
    });
    table.rows = [shell, { pid: 5002, ppid: firstPty.pid, commandLine }];
    await expect.poll(() => bar(core, first.id)).toEqual([]);
    expect(status(core, first.id)).toBe('working');
    // Its turn is still open: its end is seen.
    await states('done');
    expect(statuses).toEqual(['done']);
  });

  it("the end of a job's attach client leaves what Kiro CLI stated since", async () => {
    const { core, table, first, firstPty } = await setup(20);
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' };
    const states = async (app: string, ...list: string[]): Promise<void> => {
      firstPty.print(list.map((state) => `\x1b]7501;state=${state}:app=${app}\x07`).join(''));
      await core.host.get(first.id)!.flush();
    };
    table.rows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` }];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    await states('claude-code', 'clear', 'working', 'clear');
    await states('kiro-cli', 'idle', 'working');
    const statuses: string[] = [];
    core.model.subscribe((m) => {
      if (m.event === 'session.status') statuses.push(m.data.status.state);
    });
    firstPty.foregroundName = 'kiro-cli';
    table.rows = [shell, { pid: 5002, ppid: firstPty.pid, commandLine: '/Users/me/.local/bin/kiro-cli chat hi' }];
    await expect.poll(() => bar(core, first.id)).toEqual([]);
    expect(status(core, first.id)).toBe('working');
    // Its turn is still open: its end is seen.
    await states('kiro-cli', 'done');
    expect(statuses).toEqual(['done']);
  });

  it("the end of a job's attach client ends what it stated when no agent is left", async () => {
    const { core, table, first, firstPty } = await setup(20);
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' };
    const states = async (...list: string[]): Promise<void> => {
      firstPty.print(list.map((state) => `\x1b]7501;state=${state}:app=claude-code\x07`).join(''));
      await core.host.get(first.id)!.flush();
    };
    table.rows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` }];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await states('clear', 'working');
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    // An agent outside the session does not count.
    table.rows = [
      shell,
      { pid: 5002, ppid: firstPty.pid, commandLine: 'vim claude.md' },
      { pid: 5003, ppid: 1, commandLine: 'claude' },
    ];
    await expect.poll(() => status(core, first.id)).toBe('idle');
    // The turn ended with the client: a `done` stated now is an old result.
    await states('done');
    expect(status(core, first.id)).toBe('idle');
  });

  it("applies a background report only to a session routed for the report's job", async () => {
    const { core, table, first, firstPty } = await setup();
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${OTHER_JOB}` }];
    firstPty.foregroundName = 'claude';
    firstPty.print('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    expect(await route(core, { background: true, jobId: OTHER_JOB })).toEqual({ sessions: [first.id] });
    // A late report of JOB (the session showed it before) changes nothing; one of the routed job applies.
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('idle');
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: OTHER_JOB.toUpperCase() });
    expect(status(core, first.id)).toBe('working');
    await expect(core.dispatch('session.setStatus', { session: first.id, state: 'done', background: true })).rejects.toMatchObject({
      code: 'invalid_params',
    });
  });

  it('goes back to idle when the attach client ends where the PTY cannot tell its foreground and no marks come', async () => {
    const { core, table, first, firstPty } = await setup(20);
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: 'cmd.exe' };
    table.rows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` }];
    firstPty.foregroundName = undefined;
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    // Still attached: the timer's fresh tables show the client, nothing changes.
    const freshReads = table.freshReads;
    await expect.poll(() => table.freshReads).toBeGreaterThanOrEqual(freshReads + 2);
    expect(status(core, first.id)).toBe('working');
    expect(bar(core, first.id)).toEqual(BAR);
    // The client ends: the next fresh table has no attach client under the session.
    table.rows = [shell];
    await expect.poll(() => status(core, first.id)).toBe('idle');
    expect(bar(core, first.id)).toEqual([]);
  });

  it('session.route alone marks nothing: only an applied background report makes the command end reset the session', async () => {
    const { core, table, first, firstPty } = await setup();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    firstPty.foregroundName = 'claude';
    firstPty.print('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    // An agent calls session.route; the session's own reports go on.
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working' });
    await core.dispatch('session.setBar', { session: first.id, items: BAR });
    firstPty.print('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await core.dispatch('session.read', { session: first.id });
    expect(status(core, first.id)).toBe('working');
    expect(bar(core, first.id)).toEqual(BAR);
    // Its command's start and end clear the cached table, as every session's do.
    expect(table.clears).toBe(2);
    // The route ended with the command: a background report now changes nothing.
    await core.dispatch('session.setStatus', { session: first.id, state: 'done', background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('working');
  });

  it('clears a Claude session the attach session recorded earlier when a routed bar report applies', async () => {
    const { core, table, first, firstPty } = await setup();
    const own = 'aaaaaaaa-0000-4000-8000-000000000000';
    // An interactive claude ran in the session first.
    await core.dispatch('session.setBar', { session: first.id, items: BAR, claudeSession: own });
    expect(core.model.findClaudeSessions(own)).toEqual([first.id]);
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    expect(core.model.findClaudeSessions(own)).toEqual([]);
  });

  it("never records a routed report's Claude session on the attach session", async () => {
    const { core, table, first, firstPty } = await setup();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    firstPty.foregroundName = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB, claudeSession: UUID });
    expect(bar(core, first.id)).toEqual(BAR);
    expect(core.model.findClaudeSessions(UUID)).toEqual([]);
    // A report of the session's own Claude still records it.
    await core.dispatch('session.setBar', { session: first.id, items: BAR, claudeSession: UUID });
    expect(core.model.findClaudeSessions(UUID)).toEqual([first.id]);
  });

  it('does not route a session whose command ends while it is checked', async () => {
    const { core, table, first, firstPty } = await setup();
    table.rows = [
      { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` },
    ];
    firstPty.print('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    firstPty.foregroundName = 'claude';
    let release!: () => void;
    firstPty.foregroundGate = new Promise((resolve) => (release = resolve));
    const routing = route(core, { background: true, jobId: JOB });
    await expect.poll(() => table.reads).toBe(1);
    // The client ends while the foreground is being read, which still answers `claude`.
    firstPty.print('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await core.dispatch('session.read', { session: first.id });
    release();
    expect(await routing).toEqual({ sessions: [] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('idle');
    // The next command's attach is routed again.
    firstPty.foregroundGate = null;
    firstPty.print('\x1b]133;C\x07');
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
  });

  it('does not route a session by a table read before its command ended and a new command started', async () => {
    const { core, table, first, firstPty } = await setup();
    const shell = { pid: firstPty.pid, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell, { pid: 5001, ppid: firstPty.pid, commandLine: `claude attach ${JOB}` }];
    firstPty.print('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    firstPty.foregroundName = 'claude';
    let release!: () => void;
    table.readGate = new Promise((resolve) => (release = resolve));
    const routing = route(core, { background: true, jobId: JOB });
    await expect.poll(() => table.reads).toBe(1);
    // While the (old) table is read, the client detaches and an unrelated command starts.
    table.rows = [shell];
    firstPty.print('\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    firstPty.foregroundName = 'vim';
    await core.dispatch('session.read', { session: first.id });
    release();
    expect(await routing).toEqual({ sessions: [] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('idle');
  });
});
