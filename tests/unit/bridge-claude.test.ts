// The window bridge's Claude resume menu (`app.claudeSessions`, `app.resumeClaude`) and search
// (`app.searchClaude`, `app.openClaude`) over a core with a fake PTY backend and a temp Claude
// config folder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearClaudeSessionCache } from '../../src/core/claude-sessions';
import { startCore, type Core } from '../../src/core/core';
import type { ProcessEntry } from '../../src/core/process-table';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import { fileGate, WindowBridge } from '../../src/main/bridge';
import { FolderPaths } from '../../src/main/claude-workspace';
import type { ClaudeSearchMessage } from '../../src/preload/messages';

class FakePty implements PtyProcess {
  static nextPid = 4242;
  readonly pid = FakePty.nextPid++;
  readonly written: string[] = [];
  /** When each write happened (ms). */
  readonly writtenAt: number[] = [];
  /** Held back: the prompt is not printed until `print()`. */
  static holdPrompt = false;
  foregroundName: string | null | undefined = null;
  /** Runs inside `foreground()` before it answers. */
  onForeground: (() => void) | null = null;
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  constructor(readonly options: PtySpawnOptions) {
    // The first output makes the session ready after the short quiet period.
    if (!FakePty.holdPrompt) setTimeout(() => this.print(), 0);
  }
  print(): void {
    this.dataListeners.forEach((l) => l('$ '));
  }
  write(data: string | Buffer): void {
    this.written.push(String(data));
    this.writtenAt.push(Date.now());
  }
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
    for (const l of this.exitListeners.splice(0)) l({ exitCode: 0 });
  }
  async foreground(): Promise<string | null | undefined> {
    this.onForeground?.();
    return this.foregroundName;
  }
}

class FakeBackend implements PtyBackend {
  readonly spawned: FakePty[] = [];
  spawn(options: PtySpawnOptions): PtyProcess {
    const p = new FakePty(options);
    this.spawned.push(p);
    return p;
  }
}

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';
const roots: string[] = [];
const cores: Core[] = [];
const bridges: WindowBridge[] = [];

afterEach(async () => {
  FakePty.holdPrompt = false;
  for (const b of bridges.splice(0)) b.dispose();
  for (const c of cores.splice(0)) await c.shutdown();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  clearClaudeSessionCache();
});

/** A core with a workspace `proj` (one idle shell session) and two Claude sessions for its folder. */
async function setup(shell = '/bin/bash', platform?: NodeJS.Platform) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-bc-')));
  roots.push(root);
  const home = join(root, 'home');
  const cwd = join(root, 'proj');
  const config = join(root, 'claude');
  mkdirSync(home);
  mkdirSync(cwd);
  const dir = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  for (const [id, title] of [[A, 'First one'], [B, 'Second one']] as const) {
    writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'custom-title', customTitle: title }) + '\n');
  }
  const backend = new FakeBackend();
  /** The process table the core reads (`claude attach` clients); empty until a test fills it. */
  const table: ProcessEntry[] = [];
  /** `unreadable`: the process table cannot be read (`read` and `readFresh` give null). */
  const tableState = { unreadable: false, reads: 0, freshReads: 0 };
  const core = await startCore({
    processTable: {
      read: async () => (tableState.reads++, tableState.unreadable ? null : table),
      readFresh: async () => (tableState.freshReads++, tableState.unreadable ? null : table),
      clear: () => {},
    },
    dataDir: join(root, 'data'),
    home,
    claudeConfigDir: config,
    backend,
    shellOverride: shell,
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    host: { platform, killGraceMs: 10, readyQuietMs: 5, integratedReadyQuietMs: 5, promptSettleMs: 1 },
  });
  cores.push(core);
  /** The search's messages to the window. */
  const found: ClaudeSearchMessage[] = [];
  const bridge = new WindowBridge({ core, sendEvent: () => {}, sendOutput: () => {}, sendClaudeSearch: (message) => found.push(message), pickFolder: async () => null });
  bridges.push(bridge);
  const workspace = core.model.createWorkspace({ name: 'proj', cwd });
  const session = core.model.createSession({ workspace: workspace.id });
  return { core, backend, bridge, workspace, session, root, home, cwd, config, table, tableState, found };
}

const typed = (pty: FakePty) => pty.written.join('');
/** The typing runs in the background after `app.resumeClaude` returns. */
const typedAll = (pty: FakePty, text: string) => vi.waitFor(() => expect(typed(pty)).toBe(text));
type Rows = { rows: Array<{ id: string; title: string; open: string | null }> };

describe('app.claudeSessions', () => {
  it('lists the folder\'s rows for a workspace and for a session, none open', async () => {
    const { core, bridge, workspace, session } = await setup();
    const byWorkspace = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(byWorkspace.rows.map((r) => [r.id, r.title, r.open]).sort()).toEqual([[A, 'First one', null], [B, 'Second one', null]]);
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    // Remembered but nothing runs there: not open.
    const bySession = (await bridge.invoke('app.claudeSessions', { session: session.id })) as Rows;
    expect(bySession.rows).toHaveLength(2);
    expect(bySession.rows.every((r) => r.open === null)).toBe(true);
  });

  it('a session in its own subfolder lists that folder\'s rows; the workspace does not', async () => {
    const { core, bridge, workspace, session, cwd, config } = await setup();
    const sub = join(cwd, 'sub');
    mkdirSync(sub);
    const dir = join(config, 'projects', sub.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${C}.jsonl`), JSON.stringify({ type: 'custom-title', customTitle: 'Sub one' }) + '\n');
    core.model.setCwd(session.id, sub);
    const bySession = (await bridge.invoke('app.claudeSessions', { session: session.id })) as Rows;
    expect(bySession.rows.map((r) => r.id)).toEqual([C]);
    const byWorkspace = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(byWorkspace.rows.map((r) => r.id).sort()).toEqual([A, B]);
  });

  it('marks a session open only while a program runs in it', async () => {
    const { core, bridge, backend, workspace, session } = await setup();
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    backend.spawned.at(-1)!.foregroundName = 'claude';
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBe(session.id);
    expect(rows.find((r) => r.id === B)!.open).toBeNull();
  });

  it('answers only once its gate opens (the tests\' slow listing)', async () => {
    const { bridge, core, workspace, cwd } = await setup();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const gated = new WindowBridge({
      core,
      sendEvent: () => {},
      sendOutput: () => {},
      pickFolder: async () => null,
      claudeSessionsGate: () => gate,
    });
    bridges.push(gated);
    let answered = false;
    const answer = gated.invoke('app.claudeSessions', { workspace: workspace.id }).then((rows) => ((answered = true), rows as Rows));
    // The same listing without a gate answers, and the queued work after it runs: the gate still
    // holds the gated one back.
    await bridge.invoke('app.claudeSessions', { workspace: workspace.id });
    for (let i = 0; i < 10; i++) await new Promise(setImmediate);
    expect(answered).toBe(false);
    // The opening of a found conversation waits for it too: no session is made yet.
    const sessions = core.model.listSessions().length;
    const opening = gated.invoke('app.openClaude', { claude: A, workspace: workspace.id });
    for (let i = 0; i < 10; i++) await new Promise(setImmediate);
    expect(core.model.listSessions()).toHaveLength(sessions);
    open();
    expect((await answer).rows.map((r) => r.id).sort()).toEqual([A, B]);
    await opening;
    expect(core.model.listSessions()).toHaveLength(sessions + 1);

    // `fileGate`: opens once the file exists, checked every few milliseconds.
    const file = join(cwd, 'gate');
    let passed = false;
    vi.useFakeTimers();
    try {
      const fileGated = fileGate(file, 5);
      // Every call waits for the same check (one timer per gate).
      expect(fileGated()).toBe(fileGated());
      const waiting = fileGated().then(() => (passed = true));
      // Several checks without the file: still closed.
      await vi.advanceTimersByTimeAsync(5 * 10);
      expect(passed).toBe(false);
      writeFileSync(file, '');
      // The next check finds it.
      await vi.advanceTimersByTimeAsync(5);
      await waiting;
      expect(passed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    // Already there: opens at once.
    await fileGate(file, 5)();
  });

  it('rejects an unknown or missing target', async () => {
    const { bridge } = await setup();
    await expect(bridge.invoke('app.claudeSessions', { workspace: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(bridge.invoke('app.claudeSessions', {})).rejects.toMatchObject({ code: 'invalid_params' });
  });
});

describe('app.resumeClaude', () => {
  it('from a workspace: a new session runs the command', async () => {
    const { core, backend, bridge, workspace } = await setup();
    const before = backend.spawned.length;
    const { session } = (await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A })) as { session: string };
    expect(core.model.listSessions({ workspace: workspace.id })).toHaveLength(2);
    expect(backend.spawned).toHaveLength(before + 1);
    await typedAll(backend.spawned.at(-1)!, `claude --resume ${A}\r`);
    expect(core.model.getSession(session)!.owner).toBe('user');
  });

  it('returns at once for a new session whose shell is not ready yet; the typing follows', async () => {
    const { backend, bridge, workspace } = await setup();
    FakePty.holdPrompt = true;
    const { session } = (await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A })) as { session: string };
    expect(session).toMatch(/^s_/);
    const pty = backend.spawned.at(-1)!;
    // Resolved while the PTY has written nothing and the shell has printed nothing.
    expect(pty.written).toEqual([]);
    pty.print();
    await typedAll(pty, `claude --resume ${A}\r`);
  });

  it('a typing error is logged, not thrown', async () => {
    const { core, bridge, workspace } = await setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const typeLine = vi.spyOn(core, 'typeLine').mockRejectedValue(new Error('boom'));
    try {
      await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A });
      await vi.waitFor(() => expect(log).toHaveBeenCalled());
    } finally {
      typeLine.mockRestore();
      log.mockRestore();
    }
  });

  it('from an idle session: clears the line (bash: Ctrl+E, Ctrl+U), then types into the same shell', async () => {
    const { core, backend, bridge, session } = await setup();
    await core.dispatch('session.write', { session: session.id, text: '' }); // waits until ready
    const count = backend.spawned.length;
    const result = await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
    expect(result).toEqual({ session: session.id });
    await typedAll(backend.spawned.at(-1)!, `\x05\x15claude --resume ${A}\r`);
    expect(backend.spawned).toHaveLength(count);
  });

  it('from an idle PowerShell on Windows: Esc first', async () => {
    const { core, backend, bridge, session } = await setup('pwsh', 'win32');
    await core.dispatch('session.write', { session: session.id, text: '' });
    await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
    const pty = backend.spawned.at(-1)!;
    await typedAll(pty, `\x1bclaude --resume ${A}\r`);
    // Esc alone in its write, the text in another, so ConPTY cannot read Alt+C.
    const writes = pty.written.map((text, i) => ({ text, at: pty.writtenAt[i]! })).filter((w) => w.text);
    expect(writes.map((w) => w.text)).toEqual(['\x1b', `claude --resume ${A}`, '\r']);
    // A pause after Esc (about ESC_PAUSE_MS, 50 ms; timers may fire a little early).
    expect(writes[1]!.at - writes[0]!.at).toBeGreaterThanOrEqual(40);
  });

  it('from an idle PowerShell off Windows (Emacs mode): Ctrl+E, Ctrl+U first, never Esc', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { core, backend, bridge, session } = await setup('pwsh', platform);
      await core.dispatch('session.write', { session: session.id, text: '' });
      await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
      await typedAll(backend.spawned.at(-1)!, `\x05\x15claude --resume ${A}\r`);
    }
  });

  it('from an idle session of an unknown shell: nothing sent first', async () => {
    const { core, backend, bridge, session } = await setup('/bin/sh');
    await core.dispatch('session.write', { session: session.id, text: '' });
    await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
    await typedAll(backend.spawned.at(-1)!, `claude --resume ${A}\r`);
  });

  it('from a session where a program runs: a new session with its folder', async () => {
    const { core, backend, bridge, workspace, session } = await setup();
    const sub = join(workspace.cwd, 'sub');
    mkdirSync(sub);
    core.model.setCwd(session.id, sub);
    const first = backend.spawned.at(-1)!;
    first.foregroundName = 'sleep';
    const result = (await bridge.invoke('app.resumeClaude', { session: session.id, claude: A })) as { session: string };
    expect(result.session).not.toBe(session.id);
    expect(typed(first)).toBe('');
    const created = backend.spawned.at(-1)!;
    expect(created).not.toBe(first);
    expect(created.options.cwd).toBe(sub);
    await typedAll(created, `claude --resume ${A}\r`);
  });

  it('already open: switches to that session and types nothing; after Claude quits it resumes', async () => {
    const { core, backend, bridge, workspace, session } = await setup();
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    const pty = backend.spawned.at(-1)!;
    pty.foregroundName = 'claude';
    for (const target of [{ workspace: workspace.id }, { session: session.id }]) {
      expect(await bridge.invoke('app.resumeClaude', { ...target, claude: A.toUpperCase() })).toEqual({ session: session.id });
    }
    expect(typed(pty)).toBe('');
    const count = backend.spawned.length;
    pty.foregroundName = null;
    await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A });
    expect(backend.spawned).toHaveLength(count + 1);
  });

  it('an uppercase id is typed in lowercase', async () => {
    const { backend, bridge, workspace } = await setup();
    await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A.toUpperCase() });
    await typedAll(backend.spawned.at(-1)!, `claude --resume ${A}\r`);
  });

  it('rejects an id that is not a UUID and a target that is gone', async () => {
    const { core, bridge, workspace, session, backend } = await setup();
    const count = backend.spawned.length;
    for (const claude of ['x', `${A}; rm -rf /`, '', undefined, 5]) {
      await expect(bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude })).rejects.toMatchObject({ code: 'invalid_params' });
    }
    expect(backend.spawned).toHaveLength(count);
    await core.dispatch('session.close', { session: session.id });
    await expect(bridge.invoke('app.resumeClaude', { session: session.id, claude: A })).rejects.toMatchObject({ code: 'not_found' });
    await expect(bridge.invoke('app.resumeClaude', { workspace: 'w_gone', claude: A })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('from a session that has exited: a new session with its folder', async () => {
    const { core, backend, bridge, workspace, session } = await setup();
    const first = backend.spawned.at(-1)!;
    first.kill();
    await vi.waitFor(() => expect(core.model.getSession(session.id)!.state).toBe('exited'));
    const result = (await bridge.invoke('app.resumeClaude', { session: session.id, claude: A })) as { session: string };
    expect(result.session).not.toBe(session.id);
    expect(typed(first)).toBe('');
    const created = backend.spawned.at(-1)!;
    expect(created.options.cwd).toBe(workspace.cwd);
    await typedAll(created, `claude --resume ${A}\r`);
  });

  it('a session with an empty folder lists and resumes in the workspace folder', async () => {
    const { core, backend, bridge, workspace, session } = await setup();
    core.model.setCwd(session.id, '');
    const { rows } = (await bridge.invoke('app.claudeSessions', { session: session.id })) as Rows;
    expect(rows.map((r) => r.id).sort()).toEqual([A, B]);
    backend.spawned.at(-1)!.foregroundName = 'sleep';
    await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
    expect(backend.spawned.at(-1)!.options.cwd).toBe(workspace.cwd);
  });

  it('a session locked by an agent counts as busy: a new session beside it, nothing typed into it', async () => {
    const { core, backend, bridge, workspace } = await setup();
    const owner = core.model.listSessions({ workspace: workspace.id })[0]!;
    const locked = core.model.createSession({ workspace: workspace.id, owner: owner.id });
    expect(locked.userInput).toBe('locked');
    const lockedPty = backend.spawned.at(-1)!;
    await core.dispatch('session.write', { session: locked.id, text: '' });
    lockedPty.written.length = 0;
    const result = (await bridge.invoke('app.resumeClaude', { session: locked.id, claude: A })) as { session: string };
    expect(result.session).not.toBe(locked.id);
    expect(typed(lockedPty)).toBe('');
    await typedAll(backend.spawned.at(-1)!, `claude --resume ${A}\r`);
  });

  it('a target closed while the programs are looked up: not_found, nothing typed, no session created', async () => {
    const { core, backend, bridge, session } = await setup();
    const pty = backend.spawned.at(-1)!;
    pty.onForeground = () => core.model.closeSession({ session: session.id });
    const count = backend.spawned.length;
    const sessions = core.model.listSessions({}).length;
    await expect(bridge.invoke('app.resumeClaude', { session: session.id, claude: A })).rejects.toMatchObject({ code: 'not_found' });
    expect(typed(pty)).toBe('');
    expect(backend.spawned).toHaveLength(count);
    expect(core.model.listSessions({}).length).toBe(sessions - 1);
  });

  it.each([
    ['app.resumeClaude', `claude --resume ${A}\r`, false],
    ['app.newClaude', 'claude\r', false],
    ['app.newClaude', 'claude\r', true], // the old workspace closes too
  ])('%s: a target moved to another workspace while the programs are looked up gets the new session there (%#)', async (method, line, closes) => {
    const { core, backend, bridge, workspace, session, cwd } = await setup();
    const other = core.model.createWorkspace({ name: 'other', cwd: join(cwd, '..') });
    const pty = backend.spawned.at(-1)!;
    pty.foregroundName = 'sleep';
    let moved = false;
    pty.onForeground = () => {
      if (moved) return;
      moved = true;
      core.model.moveSession({ session: session.id, toWorkspace: other.id });
      if (closes) core.model.closeWorkspace({ workspace: workspace.id });
    };
    const result = (await bridge.invoke(method, { session: session.id, claude: A })) as { session: string };
    expect(moved).toBe(true);
    expect(result.session).not.toBe(session.id);
    expect(core.model.listSessions({ workspace: other.id }).map((s) => s.id)).toEqual([session.id, result.session]);
    expect(typed(pty)).toBe('');
    // Still the session's folder, not the new workspace's.
    expect(backend.spawned.at(-1)!.options.cwd).toBe(cwd);
    await typedAll(backend.spawned.at(-1)!, line);
  });

  it('two sessions hold the id: the one that still runs it is open, not the newest', async () => {
    const { core, backend, bridge, workspace, session } = await setup();
    const older = backend.spawned.at(-1)!;
    const newer = core.model.createSession({ workspace: workspace.id });
    const newerPty = backend.spawned.at(-1)!;
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    core.model.setBar({ session: newer.id, items: [], claudeSession: A });
    older.foregroundName = 'claude';
    newerPty.foregroundName = null;
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBe(session.id);
    const count = backend.spawned.length;
    expect(await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A })).toEqual({ session: session.id });
    expect(backend.spawned).toHaveLength(count);
  });
});

/** The pid of the background session processes in the tests' process table. */
const BG_PID = 777_001;

/** Claude's file of a background session of `id`, and its `claude bg-spare` process in the table. */
function backgroundJob(config: string, table: ProcessEntry[], id: string, jobId = id.slice(0, 8), pid = BG_PID): void {
  mkdirSync(join(config, 'sessions'), { recursive: true });
  writeFileSync(join(config, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, jobId, kind: 'bg' }));
  table.push({ pid, ppid: 1, commandLine: `/Users/me/.local/bin/claude bg-spare ${jobId}` });
}

/** A `claude attach <ref>` process under a session's shell (a child of its PTY root). */
function attachClient(table: ProcessEntry[], pty: FakePty, ref: string): void {
  table.push({ pid: pty.pid + 100_000, ppid: pty.pid, commandLine: `/usr/local/bin/claude attach ${ref}` });
}

describe('background Claude sessions (AC5)', () => {
  it('attached in a session: listed as open there and selecting it switches there, nothing typed', async () => {
    const { core, backend, bridge, workspace, config, table } = await setup();
    backgroundJob(config, table, A);
    const other = core.model.createSession({ workspace: workspace.id });
    const pty = backend.spawned.at(-1)!;
    pty.foregroundName = 'claude';
    attachClient(table, pty, A.slice(0, 8));
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBe(other.id);
    expect(rows.find((r) => r.id === B)!.open).toBeNull();
    const count = backend.spawned.length;
    expect(await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A })).toEqual({ session: other.id });
    expect(backend.spawned).toHaveLength(count);
    expect(typed(pty)).toBe('');
  });

  it('where a session cannot tell its command (Windows, no marks): one table for all jobs, no fresh read', async () => {
    const { bridge, workspace, session, config, table, tableState, backend } = await setup();
    backgroundJob(config, table, A, 'aaaa1111', BG_PID);
    backgroundJob(config, table, B, 'bbbb2222', BG_PID + 1);
    const pty = backend.spawned.at(-1)!;
    pty.foregroundName = undefined;
    attachClient(table, pty, 'aaaa1111');
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBe(session.id);
    expect(rows.find((r) => r.id === B)!.open).toBeNull();
    expect(tableState.freshReads).toBe(0);
  });

  it('attached by the full UUID counts too', async () => {
    const { bridge, workspace, session, config, table, backend } = await setup();
    backgroundJob(config, table, A);
    const pty = backend.spawned.at(-1)!;
    pty.foregroundName = 'claude';
    attachClient(table, pty, A.toUpperCase());
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBe(session.id);
  });

  it('not attached: a new session types claude attach <jobId>, not claude --resume', async () => {
    const { core, backend, bridge, workspace, config, table } = await setup();
    backgroundJob(config, table, A, 'abcd1234');
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBeNull();
    const { session } = (await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A })) as { session: string };
    expect(core.model.getSession(session)?.workspace).toBe(workspace.id);
    await typedAll(backend.spawned.at(-1)!, 'claude attach abcd1234\r');
  });

  it('from an idle session: clears the line and types claude attach into it', async () => {
    const { backend, bridge, session, config, table } = await setup();
    backgroundJob(config, table, A);
    const pty = backend.spawned.at(-1)!;
    expect(await bridge.invoke('app.resumeClaude', { session: session.id, claude: A })).toEqual({ session: session.id });
    await typedAll(pty, `\x05\x15claude attach ${A.slice(0, 8)}\r`);
  });

  it('an attach client whose command no longer runs, or of another job, does not count', async () => {
    const { backend, bridge, workspace, config, table } = await setup();
    backgroundJob(config, table, A);
    const pty = backend.spawned.at(-1)!;
    attachClient(table, pty, A.slice(0, 8)); // stale table: the shell's foreground is empty
    attachClient(table, pty, B.slice(0, 8));
    pty.foregroundName = null;
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBeNull();
    expect(rows.find((r) => r.id === B)!.open).toBeNull();
  });

  it('a background session ignores a bar that names it in a session without an attach client', async () => {
    const { core, backend, bridge, workspace, session, config, table } = await setup();
    backgroundJob(config, table, A);
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    backend.spawned.at(-1)!.foregroundName = 'claude';
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBeNull();
  });

  it('attached in two sessions: open in the most recently created one', async () => {
    const { core, backend, bridge, workspace, config, table } = await setup();
    backgroundJob(config, table, A);
    const first = backend.spawned.at(-1)!;
    const second = core.model.createSession({ workspace: workspace.id });
    const secondPty = backend.spawned.at(-1)!;
    // The newer session's client started first: the order is the sessions', not the table's.
    for (const pty of [secondPty, first]) {
      pty.foregroundName = 'claude';
      attachClient(table, pty, A.slice(0, 8));
    }
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBe(second.id);
    expect(await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A })).toEqual({ session: second.id });
    expect(typed(first) + typed(secondPty)).toBe('');
  });

  it('a session file whose live pid is not Claude Code (reused pid): resume with claude --resume', async () => {
    const { backend, bridge, workspace, config, table } = await setup();
    backgroundJob(config, table, A, 'abcd1234');
    table.find((row) => row.pid === BG_PID)!.commandLine = '/usr/bin/python3 server.py';
    await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A });
    await typedAll(backend.spawned.at(-1)!, `claude --resume ${A}\r`);
  });

  it('the process table cannot be read: best effort, a live background session types claude attach', async () => {
    const { backend, bridge, workspace, config, table, tableState } = await setup();
    // The session file names this test's process (alive): without a table only liveness is checked.
    mkdirSync(join(config, 'sessions'), { recursive: true });
    writeFileSync(join(config, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: A, jobId: 'abcd1234', kind: 'bg' }));
    const pty = backend.spawned.at(-1)!;
    pty.foregroundName = 'claude';
    attachClient(table, pty, 'abcd1234');
    tableState.unreadable = true;
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBeNull();
    await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A });
    await typedAll(backend.spawned.at(-1)!, 'claude attach abcd1234\r');
  });

  it('an interactive session file: resume as before', async () => {
    const { backend, bridge, workspace, config } = await setup();
    mkdirSync(join(config, 'sessions'));
    writeFileSync(join(config, 'sessions', '1.json'), JSON.stringify({ pid: process.pid, sessionId: A, jobId: 'aaaa', kind: 'interactive' }));
    await bridge.invoke('app.resumeClaude', { workspace: workspace.id, claude: A });
    await typedAll(backend.spawned.at(-1)!, `claude --resume ${A}\r`);
  });
});

describe('app.newClaude', () => {
  it('from a workspace: a new session types plain claude', async () => {
    const { core, backend, bridge, workspace } = await setup();
    const before = backend.spawned.length;
    await bridge.invoke('app.newClaude', { workspace: workspace.id });
    expect(core.model.listSessions({ workspace: workspace.id })).toHaveLength(2);
    expect(backend.spawned).toHaveLength(before + 1);
    await typedAll(backend.spawned.at(-1)!, 'claude\r');
  });

  it('from an idle session: clears the line and types into the same shell', async () => {
    const { core, backend, bridge, session } = await setup();
    await core.dispatch('session.write', { session: session.id, text: '' });
    const count = backend.spawned.length;
    expect(await bridge.invoke('app.newClaude', { session: session.id })).toEqual({ session: session.id });
    await typedAll(backend.spawned.at(-1)!, '\x05\x15claude\r');
    expect(backend.spawned).toHaveLength(count);
  });

  it('from a session where a program runs or that is locked: a new session with its folder', async () => {
    const { core, backend, bridge, workspace, session } = await setup();
    const first = backend.spawned.at(-1)!;
    first.foregroundName = 'sleep';
    const result = (await bridge.invoke('app.newClaude', { session: session.id })) as { session: string };
    expect(result.session).not.toBe(session.id);
    expect(typed(first)).toBe('');
    const created = backend.spawned.at(-1)!;
    expect(created.options.cwd).toBe(workspace.cwd);
    await typedAll(created, 'claude\r');

    const locked = core.model.createSession({ workspace: workspace.id, owner: session.id });
    const lockedPty = backend.spawned.at(-1)!;
    await core.dispatch('session.write', { session: locked.id, text: '' });
    lockedPty.written.length = 0;
    const again = (await bridge.invoke('app.newClaude', { session: locked.id })) as { session: string };
    expect(again.session).not.toBe(locked.id);
    expect(typed(lockedPty)).toBe('');
    await typedAll(backend.spawned.at(-1)!, 'claude\r');
  });

  it('from a session that runs claude: a new session, plain claude', async () => {
    const { core, backend, bridge, session } = await setup();
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    backend.spawned.at(-1)!.foregroundName = 'claude';
    const result = (await bridge.invoke('app.newClaude', { session: session.id })) as { session: string };
    expect(result.session).not.toBe(session.id);
    await typedAll(backend.spawned.at(-1)!, 'claude\r');
  });

  it('a target that is gone is rejected; an open Claude does not switch', async () => {
    const { core, backend, bridge, workspace, session } = await setup();
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    backend.spawned.at(-1)!.foregroundName = 'claude';
    const count = backend.spawned.length;
    const { session: created } = (await bridge.invoke('app.newClaude', { workspace: workspace.id })) as { session: string };
    expect(created).not.toBe(session.id);
    expect(backend.spawned).toHaveLength(count + 1);
    await core.dispatch('session.close', { session: session.id });
    await expect(bridge.invoke('app.newClaude', { session: session.id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(bridge.invoke('app.newClaude', { workspace: 'w_gone' })).rejects.toMatchObject({ code: 'not_found' });
  });
});

/** Writes a conversation of `folder` in which the user said `text`. */
function conversation(config: string, id: string, folder: string, text: string): void {
  const dir = join(config, 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', cwd: folder, message: { role: 'user', content: text } }) + '\n');
}

describe('app.searchClaude', () => {
  /** A bridge whose core's search the test drives: each call with what the bridge gave it. */
  async function driven() {
    const context = await setup();
    type Search = { query: string; onUpdate: Parameters<Core['searchClaude']>[1]; signal: AbortSignal; fail: (error: Error) => void };
    const searches: Search[] = [];
    context.core.searchClaude = (query, onUpdate, signal) => new Promise((_, fail) => searches.push({ query, onUpdate, signal, fail }));
    return { ...context, searches };
  }
  const update = (read: number) => ({ rows: [], found: 0, read, total: 9, done: false });

  it('answers at once; the rows follow with the number of the search', async () => {
    const { bridge, config, cwd, found } = await setup();
    conversation(config, A, cwd, 'the blue lamp');
    expect(await bridge.invoke('app.searchClaude', { search: 7, query: 'lamp' })).toEqual({ ok: true });
    await vi.waitFor(() => expect(found.at(-1)).toMatchObject({ search: 7, done: true, found: 1, rows: [{ id: A, snippet: 'the blue lamp', marks: [[9, 13]], who: 'user' }] }));
    expect(found.every((message) => message.search === 7)).toBe(true);
  });

  it('a new search ends the old one, whose late results are not sent', async () => {
    const { bridge, searches, found } = await driven();
    await bridge.invoke('app.searchClaude', { search: 1, query: 'la' });
    searches[0]!.onUpdate(update(1));
    await bridge.invoke('app.searchClaude', { search: 2, query: 'lamp' });
    expect(searches.map((s) => [s.query, s.signal.aborted])).toEqual([['la', true], ['lamp', false]]);
    searches[0]!.onUpdate(update(2));
    searches[0]!.fail(new Error('late'));
    searches[1]!.onUpdate(update(3));
    await new Promise(setImmediate);
    expect(found).toEqual([{ search: 1, ...update(1) }, { search: 2, ...update(3) }]);
  });

  it('an empty query, a reload and the end of the window only end the search', async () => {
    const { bridge, searches, found } = await driven();
    const ends = [() => bridge.invoke('app.searchClaude', { search: 9, query: ' \n' }), () => bridge.reset(), () => bridge.dispose()];
    for (const [i, end] of ends.entries()) {
      await bridge.invoke('app.searchClaude', { search: i + 1, query: 'lamp' });
      expect(searches[i]!.signal.aborted).toBe(false);
      await end();
      expect(searches[i]!.signal.aborted).toBe(true);
    }
    expect(searches).toHaveLength(3);
    expect(found).toEqual([]);
  });

  it('a failure is sent, and nothing about it is logged', async () => {
    const { bridge, searches, found } = await driven();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await bridge.invoke('app.searchClaude', { search: 4, query: 'secret' });
      searches[0]!.fail(new Error('secret'));
      await vi.waitFor(() => expect(found).toEqual([{ search: 4, failed: true }]));
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('rejects wrong parameters and leaves the search under way alone', async () => {
    const { bridge, searches } = await driven();
    await bridge.invoke('app.searchClaude', { search: 1, query: 'lamp' });
    for (const params of [{ query: 'x' }, { search: '2', query: 'x' }, { search: 2 }, { search: 2, query: 5 }]) {
      await expect(bridge.invoke('app.searchClaude', params)).rejects.toMatchObject({ code: 'invalid_params' });
    }
    expect(searches).toHaveLength(1);
    expect(searches[0]!.signal.aborted).toBe(false);
  });
});

describe('app.openClaude', () => {
  type Opened = { session: string };

  it('already open: switches to that session, nothing typed', async () => {
    const { core, backend, bridge, session } = await setup();
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    const pty = backend.spawned.at(-1)!;
    pty.foregroundName = 'claude';
    const count = backend.spawned.length;
    expect(await bridge.invoke('app.openClaude', { claude: A.toUpperCase(), workspace: null })).toEqual({ session: session.id });
    expect(backend.spawned).toHaveLength(count);
    expect(typed(pty)).toBe('');
  });

  it('resumed in its own folder, in the workspace of the closest parent folder, not the selected one', async () => {
    const { core, backend, bridge, workspace, root, cwd, config } = await setup();
    const elsewhere = join(root, 'elsewhere');
    const worktree = join(cwd, 'worktrees', 'x');
    mkdirSync(elsewhere);
    mkdirSync(worktree, { recursive: true });
    const selected = core.model.createWorkspace({ name: 'elsewhere', cwd: elsewhere });
    conversation(config, C, worktree, 'hello');
    const { session } = (await bridge.invoke('app.openClaude', { claude: C, workspace: selected.id })) as Opened;
    expect(core.model.getSession(session)).toMatchObject({ workspace: workspace.id, cwd: worktree, owner: 'user' });
    expect(backend.spawned.at(-1)!.options.cwd).toBe(worktree);
    await typedAll(backend.spawned.at(-1)!, `claude --resume ${C}\r`);

    // A folder that no workspace holds: the selected one.
    const outside = join(root, 'outside');
    mkdirSync(outside);
    conversation(config, D, outside, 'hello');
    const other = (await bridge.invoke('app.openClaude', { claude: D, workspace: selected.id })) as Opened;
    expect(core.model.getSession(other.session)).toMatchObject({ workspace: selected.id, cwd: outside });
  });

  it('a workspace whose folder is a link to the conversation\'s folder is its workspace', async () => {
    const { core, bridge, workspace, root, config } = await setup();
    const real = join(root, 'real');
    mkdirSync(join(real, 'sub'), { recursive: true });
    symlinkSync(real, join(root, 'link'), 'junction');
    const linked = core.model.createWorkspace({ name: 'linked', cwd: join(root, 'link') });
    conversation(config, C, join(real, 'sub'), 'hello');
    const { session } = (await bridge.invoke('app.openClaude', { claude: C, workspace: workspace.id })) as Opened;
    expect(core.model.getSession(session)!.workspace).toBe(linked.id);

    // A deleted folder has only the path it was written with, here through the link.
    conversation(config, D, join(root, 'link', 'gone'), 'hello');
    const deleted = (await bridge.invoke('app.openClaude', { claude: D, workspace: workspace.id })) as Opened;
    expect(core.model.getSession(deleted.session)).toMatchObject({ workspace: linked.id, cwd: linked.cwd });
  });

  it('the selected workspace closed meanwhile: the first one, no new workspace', async () => {
    const { core, bridge, root, config } = await setup();
    const selected = core.model.createWorkspace({ name: 'closed', cwd: root });
    core.model.closeWorkspace({ workspace: selected.id });
    const before = core.model.listWorkspaces().map((ws) => ws.id);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    conversation(config, C, outside, 'hello');
    const { session } = (await bridge.invoke('app.openClaude', { claude: C, workspace: selected.id })) as Opened;
    expect(core.model.getSession(session)).toMatchObject({ workspace: before[0], cwd: outside });
    expect(core.model.listWorkspaces().map((ws) => ws.id)).toEqual(before);
  });

  it('in the background: attached instead of resumed', async () => {
    const { core, backend, bridge, workspace, config, table, cwd } = await setup();
    conversation(config, A, cwd, 'hello');
    backgroundJob(config, table, A, 'abcd1234');
    const { session } = (await bridge.invoke('app.openClaude', { claude: A, workspace: null })) as Opened;
    expect(core.model.getSession(session)!.workspace).toBe(workspace.id);
    await typedAll(backend.spawned.at(-1)!, 'claude attach abcd1234\r');
  });

  it('a deleted folder: the workspace of its closest parent, in that workspace\'s folder', async () => {
    const { core, backend, bridge, workspace, root, cwd, config } = await setup();
    const selected = core.model.createWorkspace({ name: 'other', cwd: root });
    conversation(config, C, join(cwd, 'gone'), 'hello');
    const { session } = (await bridge.invoke('app.openClaude', { claude: C, workspace: selected.id })) as Opened;
    expect(core.model.getSession(session)).toMatchObject({ workspace: workspace.id, cwd });
    await typedAll(backend.spawned.at(-1)!, `claude --resume ${C}\r`);
  });

  it('an unknown folder, or one that does not answer: the selected workspace, in its folder', async () => {
    const { core, bridge, home, cwd, config } = await setup();
    const selected = core.model.createWorkspace({ name: 'home', cwd: home });
    // The file of A names no folder.
    const first = (await bridge.invoke('app.openClaude', { claude: A, workspace: selected.id })) as Opened;
    expect(core.model.getSession(first.session)).toMatchObject({ workspace: selected.id, cwd: home });

    conversation(config, C, cwd, 'hello');
    const resolve = vi.spyOn(FolderPaths.prototype, 'resolve').mockResolvedValue(new Map());
    try {
      const second = (await bridge.invoke('app.openClaude', { claude: C, workspace: selected.id })) as Opened;
      expect(core.model.getSession(second.session)).toMatchObject({ workspace: selected.id, cwd: home });
      expect(resolve.mock.calls[0]![0][0]).toBe(cwd);
    } finally {
      resolve.mockRestore();
    }
  });

  it('no workspace: a new one named after the folder; for a deleted folder, in the home folder', async () => {
    for (const deleted of [false, true]) {
      const { core, bridge, home, root, config } = await setup();
      for (const ws of core.model.listWorkspaces()) core.model.closeWorkspace({ workspace: ws.id });
      const folder = join(root, 'my-project');
      if (!deleted) mkdirSync(folder);
      conversation(config, C, folder, 'hello');
      const { session } = (await bridge.invoke('app.openClaude', { claude: C, workspace: null })) as Opened;
      const cwd = deleted ? home : folder;
      expect(core.model.listWorkspaces()).toMatchObject([{ name: 'my-project', cwd, sessions: [session] }]);
      expect(core.model.getSession(session)!.cwd).toBe(cwd);
    }
  });

  it('no workspace and no answer from the folder: named after it, in the home folder; `default` when the file names none', async () => {
    const resolve = vi.spyOn(FolderPaths.prototype, 'resolve').mockResolvedValue(new Map());
    try {
      for (const [claude, name] of [[C, 'my-project'], [A, 'default']] as const) {
        const { core, bridge, home, root, config } = await setup();
        for (const ws of core.model.listWorkspaces()) core.model.closeWorkspace({ workspace: ws.id });
        conversation(config, C, join(root, 'my-project'), 'hello');
        const { session } = (await bridge.invoke('app.openClaude', { claude, workspace: null })) as Opened;
        expect(core.model.listWorkspaces()).toMatchObject([{ name, cwd: home, sessions: [session] }]);
      }
    } finally {
      resolve.mockRestore();
    }
  });

  it('a conversation that is gone and wrong parameters are rejected; nothing is created', async () => {
    const { core, backend, bridge, workspace } = await setup();
    const count = backend.spawned.length;
    await expect(bridge.invoke('app.openClaude', { claude: C, workspace: workspace.id })).rejects.toMatchObject({
      code: 'not_found',
      message: 'This conversation no longer exists',
    });
    for (const params of [{ claude: 'x; rm -rf /', workspace: null }, { workspace: null }, { claude: A, workspace: 5 }]) {
      await expect(bridge.invoke('app.openClaude', params)).rejects.toMatchObject({ code: 'invalid_params' });
    }
    expect(backend.spawned).toHaveLength(count);
    expect(core.model.listSessions({ workspace: workspace.id })).toHaveLength(1);
  });
});
