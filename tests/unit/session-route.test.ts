// `session.route`: the Mindal sessions a Claude Code hook or status line report applies to, over a
// core with a fake backend and a fake process table.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { ProcessEntry, ProcessTableReader } from '../../src/core/process-table';
import type { Session } from '../../src/core/protocol';
import { FakeBackend } from '../fake-backend';

const UUID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
const JOB = '9cb27d19';
const OTHER_JOB = 'abcdef01';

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
  return { core, backend, table, first, firstProgram: backend.started[0]! };
}

const route = (core: Core, params: Record<string, unknown>) => core.dispatch('session.route', params) as Promise<{ sessions: string[] }>;

describe('run ids and session.route without background', () => {
  it('drops a setStatus/getBar/setBar whose run id is not that of the program in its session, and one for a session that is gone', async () => {
    const { core, first } = await setup();
    const stale = { session: first.id, runId: 'deadbeefdeadbeef' };
    expect(await core.dispatch('session.setStatus', { ...stale, state: 'working' })).toEqual({ skipped: true });
    expect(await core.dispatch('session.setBar', { ...stale, items: [{ type: 'text', text: 'x' }] })).toEqual({ skipped: true });
    expect(await core.dispatch('session.getBar', { ...stale })).toEqual({ skipped: true });
    expect(await core.dispatch('session.setStatus', { session: 's_gone', runId: 'deadbeefdeadbeef', state: 'working' })).toEqual({ skipped: true });
    expect(core.model.getSession(first.id)?.status.state).toBe('idle');
    expect(core.model.getSession(first.id)?.bar).toEqual([]);
    const { runId } = core.host.get(first.id)!;
    await core.dispatch('session.setStatus', { session: first.id, runId, state: 'working' });
    expect(core.model.getSession(first.id)?.status.state).toBe('working');
    expect(await core.dispatch('session.setStatus', { session: 's_gone', runId, state: 'done' })).toEqual({ skipped: true });
    const other = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    expect(await core.dispatch('session.setStatus', { session: other.id, runId, state: 'done' })).toEqual({ skipped: true });
    await expect(core.dispatch('session.setStatus', { runId, state: 'done' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(core.dispatch('session.getBar', { session: first.id, runId: 5 })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('session.route is for background reports only', async () => {
    const { core, table, first } = await setup();
    await expect(route(core, { session: first.id })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(route(core, { session: first.id, runId: core.host.get(first.id)!.runId })).rejects.toMatchObject({ code: 'invalid_params' });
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
    const { core, backend, table, first, firstProgram } = await setup();
    const second = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    const secondProgram = backend.last();
    const third = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    const thirdProgram = backend.last();
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: secondProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: secondProgram.programPid!, commandLine: `claude attach ${JOB}` },
      { pid: thirdProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5002, ppid: thirdProgram.programPid!, commandLine: 'claude attach aaaaaaaa' },
    ];
    secondProgram.foreground = 'claude';
    thirdProgram.foreground = 'claude';
    const stale = { session: first.id, runId: 'deadbeefdeadbeef' };
    expect(await route(core, { ...stale, background: true, claudeSession: UUID, jobId: JOB })).toEqual({ sessions: [second.id] });
    // Routing may use the backend's cached foreground table (one `ps` per status line tick at most).
    expect(secondProgram.foregroundAsked.at(-1)).toEqual({ cached: true });
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [second.id] });
    expect(await route(core, { background: true, claudeSession: UUID })).toEqual({ sessions: [second.id] });

    table.rows[2]!.commandLine = `node /usr/local/bin/claude attach ${UUID.slice(0, 10).toUpperCase()}`;
    expect(await route(core, { background: true, claudeSession: UUID, jobId: JOB })).toEqual({ sessions: [second.id] });
    // A job id alone cannot match a longer UUID prefix.
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [] });
    expect(await route(core, { background: true, claudeSession: 'bbbbbbbb-0000-0000-0000-000000000000' })).toEqual({ sessions: [] });
  });

  it('leaves out sessions whose command has ended (a stale table) and exited sessions', async () => {
    const { core, table, first, firstProgram } = await setup();
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    const params = { background: true, claudeSession: UUID, jobId: JOB };
    // No shell marks: the PTY's foreground decides.
    firstProgram.foreground = null;
    expect(await route(core, params)).toEqual({ sessions: [] });
    // Cannot tell, no OSC 133 C seen: the client in the cached table counts (no fresh read).
    firstProgram.foreground = undefined;
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    firstProgram.foreground = 'claude';
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    // Where the PTY cannot tell, the marks do: a C seen and then D or A means no command runs.
    firstProgram.foreground = undefined;
    firstProgram.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    firstProgram.output('\x1b]133;D;0\x07');
    expect(await route(core, params)).toEqual({ sessions: [] });
    firstProgram.output('\x1b]133;C\x07');
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    expect(table.freshReads).toBe(0);
    // A shell that sends A and D but no C for the line (pwsh without PSReadLine, a compound-only
    // bash line): the PTY's foreground still decides.
    firstProgram.output('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    firstProgram.foreground = 'claude';
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
    firstProgram.foreground = null;
    expect(await route(core, params)).toEqual({ sessions: [] });
    firstProgram.exit(0);
    expect(await route(core, params)).toEqual({ sessions: [] });
  });

  it('routes to a shell that sends only OSC 133 A and D while its foreground is the client', async () => {
    const { core, table, first, firstProgram } = await setup();
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    const params = { background: true, claudeSession: UUID, jobId: JOB };
    firstProgram.output('\x1b]133;D;0\x07\x1b]133;A\x07PS> ');
    firstProgram.foreground = 'claude';
    expect(await route(core, params)).toEqual({ sessions: [first.id] });
  });

  it('routes by the cached table, with no fresh read, where the PTY cannot tell its foreground and no marks come (Windows: cmd.exe, pwsh without PSReadLine)', async () => {
    const { core, table, first, firstProgram } = await setup();
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: 'pwsh.exe' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    table.freshRows = [table.rows[0]!];
    firstProgram.foreground = undefined;
    firstProgram.output('\x1b]133;D;0\x07\x1b]133;A\x07PS> ');
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    expect(table.freshReads).toBe(0);
    // The cached table without the client routes nowhere.
    table.rows = [table.rows[0]!];
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [] });
    expect(table.freshReads).toBe(0);
  });

  it('reads no fresh table when the cached one names no session; any command start or end clears the cache', async () => {
    const { core, backend, table, first, firstProgram } = await setup();
    const other = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    const otherProgram = backend.last();
    const shell = { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell];
    table.freshRows = [shell, { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` }];
    firstProgram.foreground = 'claude';
    // An unattached job: the cached table decides, no fresh read.
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [] });
    expect(table.freshReads).toBe(0);
    // A command starts or ends in any session (routed or not): the cached table is forgotten.
    const clears = table.clears;
    firstProgram.output('\x1b]133;C\x07');
    await core.dispatch('session.read', { session: first.id });
    expect(table.clears).toBe(clears + 1);
    otherProgram.output('\x1b]133;C\x07');
    await core.dispatch('session.read', { session: other.id });
    expect(table.clears).toBe(clears + 2);
    otherProgram.output('\x1b]133;D;0\x07');
    await core.dispatch('session.read', { session: other.id });
    expect(table.clears).toBe(clears + 3);
    // The backend's cached foreground table too.
    expect(backend.foregroundCacheClears).toBe(3);
    table.rows = table.freshRows;
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    expect(table.freshReads).toBe(0);
  });

  it('routes to an exec session that runs the attach client itself', async () => {
    const { core, backend, table, first } = await setup();
    const exec = (await core.dispatch('session.create', { workspace: first.workspace, exec: `claude attach ${JOB}` })) as Session;
    await expect.poll(() => backend.started.length).toBe(2);
    const execProgram = backend.last();
    execProgram.foreground = null;
    table.rows = [{ pid: execProgram.programPid!, ppid: 1, commandLine: `claude attach ${JOB}` }];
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
    const { core, backend, table, first, firstProgram } = await setup();
    const other = (await core.dispatch('session.create', { workspace: first.workspace })) as Session;
    const otherProgram = backend.last();
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    firstProgram.foreground = 'claude';
    firstProgram.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    otherProgram.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    await core.dispatch('session.setStatus', { session: other.id, state: 'working' });
    await core.dispatch('session.setBar', { session: other.id, items: BAR });
    expect(status(core, first.id)).toBe('working');
    expect(bar(core, first.id)).toEqual(BAR);

    // A command that is not routed ends: nothing changes there.
    otherProgram.output('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    // The attach client ends: the shell shows its prompt.
    const clears = table.clears;
    firstProgram.foreground = null;
    firstProgram.output('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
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
    firstProgram.output('\x1b]133;C\x07\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await core.dispatch('session.read', { session: first.id });
    expect(status(core, first.id)).toBe('done');
  });

  it('goes back to idle when the attach client ends in a shell without OSC 133 marks', async () => {
    const { core, table, first, firstProgram } = await setup(20);
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    firstProgram.foreground = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    // Still attached: the timer's checks change nothing.
    const calls = firstProgram.foregroundAsked.length;
    await expect.poll(() => firstProgram.foregroundAsked.length).toBeGreaterThanOrEqual(calls + 2);
    expect(status(core, first.id)).toBe('working');
    expect(bar(core, first.id)).toEqual(BAR);
    // The client ends; no mark comes, the PTY's foreground is the shell again.
    firstProgram.foreground = null;
    await expect.poll(() => status(core, first.id)).toBe('idle');
    expect(bar(core, first.id)).toEqual([]);
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('idle');
  });

  it('keeps its status while the connection to its process is being made again', async () => {
    const { core, backend, table, first, firstProgram } = await setup(20);
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    firstProgram.foreground = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'blocked', msg: 'a question', background: true, jobId: JOB });
    let answer!: () => void;
    backend.slow.set(first.id, new Promise((resolve) => (answer = resolve)));
    await firstProgram.loseConnection();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(core.model.getSession(first.id)?.status).toMatchObject({ state: 'blocked', msg: 'a question' });
    // It is checked again afterwards.
    answer();
    const asked = firstProgram.foregroundAsked.length;
    await expect.poll(() => firstProgram.foregroundAsked.length).toBeGreaterThanOrEqual(asked + 2);
    expect(status(core, first.id)).toBe('blocked');
    firstProgram.foreground = null;
    await expect.poll(() => status(core, first.id)).toBe('idle');
  });

  it('goes back to idle when another program follows the attach client in a shell without OSC 133 marks', async () => {
    const { core, table, first, firstProgram } = await setup(20);
    const shell = { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell, { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` }];
    firstProgram.foreground = 'claude';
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
    firstProgram.foreground = 'vim';
    table.rows = [shell, { pid: 5002, ppid: firstProgram.programPid!, commandLine: 'vim notes.txt' }];
    await expect.poll(() => status(core, first.id)).toBe('idle');
    expect(bar(core, first.id)).toEqual([]);
  });

  it('goes back to idle in a shell without OSC 133 marks when its client detaches and attaches another job', async () => {
    const { core, table, first, firstProgram } = await setup(20);
    const shell = { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell, { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` }];
    firstProgram.foreground = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    const freshReads = table.freshReads;
    await expect.poll(() => table.freshReads).toBeGreaterThanOrEqual(freshReads + 2);
    expect(status(core, first.id)).toBe('working');
    // The client of JOB ends and an (idle) client of another job runs there: it does not keep JOB's status.
    table.rows = [shell, { pid: 5002, ppid: firstProgram.programPid!, commandLine: `claude attach ${OTHER_JOB}` }];
    await expect.poll(() => status(core, first.id)).toBe('idle');
  });

  it("applies a background report only to a session routed for the report's job", async () => {
    const { core, table, first, firstProgram } = await setup();
    const shell = { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell, { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${OTHER_JOB}` }];
    firstProgram.foreground = 'claude';
    firstProgram.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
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
    const { core, table, first, firstProgram } = await setup(20);
    const shell = { pid: firstProgram.programPid!, ppid: 1, commandLine: 'cmd.exe' };
    table.rows = [shell, { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` }];
    firstProgram.foreground = undefined;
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
    const { core, table, first, firstProgram } = await setup();
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    firstProgram.foreground = 'claude';
    firstProgram.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    // An agent calls session.route; the session's own reports go on.
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working' });
    await core.dispatch('session.setBar', { session: first.id, items: BAR });
    firstProgram.output('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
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
    const { core, table, first, firstProgram } = await setup();
    const own = 'aaaaaaaa-0000-4000-8000-000000000000';
    // An interactive claude ran in the session first.
    await core.dispatch('session.setBar', { session: first.id, items: BAR, claudeSession: own });
    expect(core.model.findClaudeSessions(own)).toEqual([first.id]);
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    firstProgram.foreground = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB });
    expect(core.model.findClaudeSessions(own)).toEqual([]);
  });

  it("never records a routed report's Claude session on the attach session", async () => {
    const { core, table, first, firstProgram } = await setup();
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    firstProgram.foreground = 'claude';
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
    await core.dispatch('session.setBar', { session: first.id, items: BAR, background: true, jobId: JOB, claudeSession: UUID });
    expect(bar(core, first.id)).toEqual(BAR);
    expect(core.model.findClaudeSessions(UUID)).toEqual([]);
    // A report of the session's own Claude still records it.
    await core.dispatch('session.setBar', { session: first.id, items: BAR, claudeSession: UUID });
    expect(core.model.findClaudeSessions(UUID)).toEqual([first.id]);
  });

  it('does not route a session whose command ends while it is checked', async () => {
    const { core, table, first, firstProgram } = await setup();
    table.rows = [
      { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' },
      { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` },
    ];
    firstProgram.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    firstProgram.foreground = () => gate.then(() => 'claude');
    const routing = route(core, { background: true, jobId: JOB });
    await expect.poll(() => table.reads).toBe(1);
    // The client ends while the foreground is being read, which still answers `claude`.
    firstProgram.output('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await core.dispatch('session.read', { session: first.id });
    release();
    expect(await routing).toEqual({ sessions: [] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('idle');
    // The next command's attach is routed again.
    firstProgram.foreground = 'claude';
    firstProgram.output('\x1b]133;C\x07');
    expect(await route(core, { background: true, jobId: JOB })).toEqual({ sessions: [first.id] });
  });

  it('does not route a session by a table read before its command ended and a new command started', async () => {
    const { core, table, first, firstProgram } = await setup();
    const shell = { pid: firstProgram.programPid!, ppid: 1, commandLine: '/bin/sh' };
    table.rows = [shell, { pid: 5001, ppid: firstProgram.programPid!, commandLine: `claude attach ${JOB}` }];
    firstProgram.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    firstProgram.foreground = 'claude';
    let release!: () => void;
    table.readGate = new Promise((resolve) => (release = resolve));
    const routing = route(core, { background: true, jobId: JOB });
    await expect.poll(() => table.reads).toBe(1);
    // While the (old) table is read, the client detaches and an unrelated command starts.
    table.rows = [shell];
    firstProgram.output('\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C\x07');
    firstProgram.foreground = 'vim';
    await core.dispatch('session.read', { session: first.id });
    release();
    expect(await routing).toEqual({ sessions: [] });
    await core.dispatch('session.setStatus', { session: first.id, state: 'working', background: true, jobId: JOB });
    expect(status(core, first.id)).toBe('idle');
  });
});
