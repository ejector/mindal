// The window bridge's Claude resume menu (`app.claudeSessions`, `app.resumeClaude`) over a core
// with a fake PTY backend and a temp Claude config folder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearClaudeSessionCache } from '../../src/core/claude-sessions';
import { startCore, type Core } from '../../src/core/core';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import { WindowBridge } from '../../src/main/bridge';

class FakePty implements PtyProcess {
  readonly pid = 4242;
  readonly written: string[] = [];
  foregroundName: string | null = null;
  /** Runs inside `foreground()` before it answers. */
  onForeground: (() => void) | null = null;
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  constructor(readonly options: PtySpawnOptions) {
    // The first output makes the session ready after the short quiet period.
    setTimeout(() => this.dataListeners.forEach((l) => l('$ ')), 0);
  }
  write(data: string | Buffer): void {
    this.written.push(String(data));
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
const roots: string[] = [];
const cores: Core[] = [];
const bridges: WindowBridge[] = [];

afterEach(async () => {
  for (const b of bridges.splice(0)) b.dispose();
  for (const c of cores.splice(0)) await c.shutdown();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  clearClaudeSessionCache();
});

/** A core with a workspace `proj` (one idle shell session) and two Claude sessions for its folder. */
async function setup(shell = '/bin/bash', platform?: NodeJS.Platform) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-bc-')));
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
  const core = await startCore({
    dataDir: join(root, 'data'),
    home,
    claudeConfigDir: config,
    backend,
    shellOverride: shell,
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    host: { killGraceMs: 10, readyQuietMs: 5, integratedReadyQuietMs: 5, promptSettleMs: 1 },
  });
  cores.push(core);
  const bridge = new WindowBridge({ core, sendEvent: () => {}, sendOutput: () => {}, pickFolder: async () => null, platform });
  bridges.push(bridge);
  const workspace = core.model.createWorkspace({ name: 'proj', cwd });
  const session = core.model.createSession({ workspace: workspace.id });
  return { core, backend, bridge, workspace, session, cwd };
}

const typed = (pty: FakePty) => pty.written.join('');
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

  it('marks a session open only while a program runs in it', async () => {
    const { core, bridge, backend, workspace, session } = await setup();
    core.model.setBar({ session: session.id, items: [], claudeSession: A });
    backend.spawned.at(-1)!.foregroundName = 'claude';
    const { rows } = (await bridge.invoke('app.claudeSessions', { workspace: workspace.id })) as Rows;
    expect(rows.find((r) => r.id === A)!.open).toBe(session.id);
    expect(rows.find((r) => r.id === B)!.open).toBeNull();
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
    expect(typed(backend.spawned.at(-1)!)).toBe(`claude --resume ${A}\r`);
    expect(core.model.getSession(session)!.owner).toBe('user');
  });

  it('from an idle session: clears the line (bash: Ctrl+E, Ctrl+U), then types into the same shell', async () => {
    const { core, backend, bridge, session } = await setup();
    await core.dispatch('session.write', { session: session.id, text: '' }); // waits until ready
    const count = backend.spawned.length;
    const result = await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
    expect(result).toEqual({ session: session.id });
    expect(typed(backend.spawned.at(-1)!)).toBe(`\x05\x15claude --resume ${A}\r`);
    expect(backend.spawned).toHaveLength(count);
  });

  it('from an idle PowerShell on Windows: Esc first', async () => {
    const { core, backend, bridge, session } = await setup('pwsh', 'win32');
    await core.dispatch('session.write', { session: session.id, text: '' });
    await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
    expect(typed(backend.spawned.at(-1)!)).toBe(`\x1bclaude --resume ${A}\r`);
  });

  it('from an idle PowerShell off Windows (Emacs mode): Ctrl+E, Ctrl+U first, never Esc', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { core, backend, bridge, session } = await setup('pwsh', platform);
      await core.dispatch('session.write', { session: session.id, text: '' });
      await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
      expect(typed(backend.spawned.at(-1)!)).toBe(`\x05\x15claude --resume ${A}\r`);
    }
  });

  it('from an idle session of an unknown shell: nothing sent first', async () => {
    const { core, backend, bridge, session } = await setup('/bin/sh');
    await core.dispatch('session.write', { session: session.id, text: '' });
    await bridge.invoke('app.resumeClaude', { session: session.id, claude: A });
    expect(typed(backend.spawned.at(-1)!)).toBe(`claude --resume ${A}\r`);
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
    expect(typed(created)).toBe(`claude --resume ${A}\r`);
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
    expect(typed(created)).toBe(`claude --resume ${A}\r`);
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
    expect(typed(backend.spawned.at(-1)!)).toBe(`claude --resume ${A}\r`);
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
