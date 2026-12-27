// The list of closed sessions in the core: the agent API's closes are always recorded as `agent`;
// a listed closed session keeps its history in `history/<id>.snap` (the startup prune keeps it, a
// dropped entry loses it); `session.reopen` starts it again with that history, the `── reopened ·`
// separator and, when Claude Code ran in it, its resume line typed at the first prompt (whatever
// `restore.enabled` says). Over cores with a fake PTY backend, a temp data folder and a temp
// Claude config folder.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JOB_STOP_EXIT_CODES, reopenSeparator, startCore, type Core } from '../../src/core/core';
import type { ClosedEntry } from '../../src/core/model';
import type { Disposable, PtyBackend, PtyExit, PtyProcess } from '../../src/core/pty-backend';
import type { Session, SessionId } from '../../src/core/protocol';

const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_CLAUDE_ID = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const NOW = new Date(2026, 11, 19, 9, 5);

class FakePty implements PtyProcess {
  static nextPid = 6000;
  /** Whether a new shell shows its first prompt on its own (else the test outputs it). */
  static autoPrompt = true;
  readonly pid = FakePty.nextPid++;
  readonly written: string[] = [];
  /** The session's nonce, which the shell integration sends after each line. */
  nonce = '';
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  constructor() {
    // The first prompt (with its OSC 133 A mark) makes the session ready after the settle period.
    if (FakePty.autoPrompt) setTimeout(() => this.prompt(), 0);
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
    for (const l of this.exitListeners.splice(0)) l({ exitCode: 129 });
  }
  async foreground(): Promise<string | null | undefined> {
    return null;
  }
  output(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
  prompt(): void {
    this.output('\x1b]133;A\x07$ ');
  }
  /** The shell runs a line: its folder and prompt, then the line (OSC 633 E with the nonce) and its start. */
  run(line: string, cwd: string): void {
    const escaped = line.replace(/\\/g, '\\\\').replace(/;/g, '\\x3b');
    this.output(`\x1b]7;file://host${cwd.split('/').map(encodeURIComponent).join('/')}\x07\x1b]133;A\x07$ \x1b]133;B\x07\x1b]633;E;${escaped};${this.nonce}\x07\x1b]133;C\x07`);
  }
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  FakePty.autoPrompt = true;
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Setup {
  root: string;
  dataDir: string;
  home: string;
  config: string;
  /** The project folder (real path) the lines run in. */
  proj: string;
}

function dataFolder(): Setup {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-reopen-')));
  roots.push(root);
  const s = { root, dataDir: join(root, 'data'), home: join(root, 'home'), config: join(root, 'claude'), proj: join(root, 'proj') };
  for (const dir of [s.dataDir, s.home, s.config, s.proj]) mkdirSync(dir);
  return s;
}

/** A conversation file of Claude for the project folder. */
function conversation(s: Setup, id: string): void {
  const dir = join(s.config, 'projects', s.proj.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), '{"type":"user"}\n');
}

interface Started {
  core: Core;
  /** Every PTY spawned, in order. */
  ptys: FakePty[];
  /** The PTY of a session (its latest one). */
  ptyOf: (id: SessionId) => FakePty;
}

/** A shell Mindal injects (its prompt marks are what the typed lines wait for); the fake PTY plays it. */
async function start(s: Setup, shell = '/bin/bash'): Promise<Started> {
  const ptys: FakePty[] = [];
  const byPid = new Map<number, FakePty>();
  const backend: PtyBackend = {
    spawn: () => {
      const pty = new FakePty();
      ptys.push(pty);
      byPid.set(pty.pid, pty);
      return pty;
    },
  };
  const core = await startCore({
    dataDir: s.dataDir,
    home: s.home,
    claudeConfigDir: s.config,
    backend,
    shellOverride: shell,
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    saveDebounceMs: 5,
    now: () => NOW,
    host: { killGraceMs: 10, readyQuietMs: 5, integratedReadyQuietMs: 5, promptSettleMs: 1 },
  });
  cores.push(core);
  const ptyOf = (id: SessionId): FakePty => {
    const pty = byPid.get(core.host.get(id)!.pid!)!;
    pty.nonce = core.host.get(id)!.nonce;
    return pty;
  };
  return { core, ptys, ptyOf };
}

async function quit(core: Core): Promise<void> {
  cores.splice(cores.indexOf(core), 1);
  await core.shutdown();
}

/** A new session of the first workspace, started in the project folder, once its first prompt settled. */
async function newSession(core: Core, s: Setup, name: string, extra: Record<string, unknown> = {}): Promise<Session> {
  const created = (await core.dispatch('session.create', { workspace: core.model.listWorkspaces()[0]!.id, name, cwd: s.proj, ...extra })) as Session;
  await core.host.get(created.id)!.whenReady(1000, true);
  return created;
}

const snapPath = (s: Setup, id: SessionId): string => join(s.dataDir, 'history', `${id}.snap`);

/** The text a session's terminal shows. */
async function screen(core: Core, id: SessionId): Promise<string> {
  return ((await core.dispatch('session.read', { session: id })) as { text: string }).text;
}

/** The list of closed sessions in `state.json` as written last. */
function savedClosed(s: Setup): ClosedEntry[] {
  return (JSON.parse(readFileSync(join(s.dataDir, 'state.json'), 'utf8')) as { closed?: ClosedEntry[] }).closed ?? [];
}

describe('closed sessions in the core', () => {
  it("records the agent API's closes as agent, whatever by param they carry", async () => {
    const s = dataFolder();
    const { core } = await start(s);
    const x = await newSession(core, s, 'x');
    await core.dispatch('session.close', { session: x.id, by: 'window' });
    expect(core.model.closedEntry({ session: x.id }).by).toBe('agent');
    expect(() => core.model.closedEntry({ by: 'window' })).toThrow('No closed session to reopen');
  });

  it("keeps the listed closed sessions' snapshots at startup and prunes the others", async () => {
    const s = dataFolder();
    const { core: first } = await start(s);
    const closed = await newSession(first, s, 'closed');
    await first.dispatch('session.close', { session: closed.id });
    await quit(first);

    const historyDir = join(s.dataDir, 'history');
    mkdirSync(historyDir, { recursive: true });
    const kept = snapPath(s, closed.id);
    const orphan = join(historyDir, 's_zzzz.snap');
    writeFileSync(kept, 'closed output\r\n');
    writeFileSync(orphan, 'nobody');

    const { core: second } = await start(s);
    expect(second.model.isListedClosed(closed.id)).toBe(true);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(orphan)).toBe(false);
  });

  it('writes the history at the close and shows it on reopen, then the separator and a new shell', async () => {
    const s = dataFolder();
    const { core, ptyOf } = await start(s);
    const x = await newSession(core, s, 'x');
    ptyOf(x.id).output('echo old\r\nold output line\r\n');
    await core.dispatch('session.close', { session: x.id });
    await vi.waitFor(() => expect(existsSync(snapPath(s, x.id))).toBe(true));
    const saved = readFileSync(snapPath(s, x.id), 'utf8');
    expect(saved).toContain('old output line');
    // Taken before the kill: the exit line is not part of it.
    expect(saved).not.toContain('Session exited');

    const back = (await core.dispatch('session.reopen', {})) as Session;
    expect(back).toMatchObject({ id: x.id, name: 'x', cwd: s.proj, mode: 'shell', state: 'running' });
    // A new shell: another PTY, its first prompt after the separator.
    await core.host.get(x.id)!.whenReady(1000, true);
    const text = await screen(core, x.id);
    expect(text).toContain('old output line');
    expect(text).toContain(reopenSeparator(NOW));
    expect(reopenSeparator(NOW)).toBe('── reopened · 2026-12-19 09:05 ──');
    expect(text.indexOf('old output line')).toBeLessThan(text.indexOf(reopenSeparator(NOW)));
    expect(text.slice(text.indexOf(reopenSeparator(NOW)))).toContain('$');
    expect(text).not.toContain('Session exited');
    expect(core.model.isListedClosed(x.id)).toBe(false);
  });

  it('reopens one at a time and fails with not_found when nothing is listed or the ID is unknown', async () => {
    const s = dataFolder();
    const { core } = await start(s);
    await expect(core.dispatch('session.reopen', {})).rejects.toMatchObject({ code: 'not_found', message: 'No closed session to reopen' });
    await expect(core.dispatch('session.reopen', { session: 's_nope' })).rejects.toMatchObject({
      code: 'not_found',
      message: 'Closed session not found: s_nope',
    });
    const a = await newSession(core, s, 'a');
    const b = await newSession(core, s, 'b');
    await core.dispatch('session.close', { session: a.id });
    await core.dispatch('session.close', { session: b.id });
    const [first, second] = (await Promise.all([core.dispatch('session.reopen', {}), core.dispatch('session.reopen', {})])) as [Session, Session];
    expect([first.id, second.id]).toEqual([b.id, a.id]);
    await expect(core.dispatch('session.reopen', {})).rejects.toMatchObject({ code: 'not_found' });
  });

  it("brings back a with-helpers close whole, each session with its own history, and answers the asked helper", async () => {
    const s = dataFolder();
    const { core, ptyOf } = await start(s);
    const parent = await newSession(core, s, 'parent');
    const child = await newSession(core, s, 'child', { parent: parent.id });
    ptyOf(parent.id).output('parent says hi\r\n');
    ptyOf(child.id).output('child says hi\r\n');
    await core.dispatch('session.close', { session: parent.id, withHelpers: true });
    const back = (await core.dispatch('session.reopen', { session: child.id })) as Session;
    expect(back.id).toBe(child.id);
    expect(core.model.getSession(child.id)?.parent).toBe(parent.id);
    expect(await screen(core, parent.id)).toContain('parent says hi');
    const childText = await screen(core, child.id);
    expect(childText).toContain('child says hi');
    expect(childText).not.toContain('parent says hi');
  });

  it("deletes the snapshots of entries dropped past their kind's cap and by a workspace close", async () => {
    const s = dataFolder();
    const { core } = await start(s);
    const ws = core.model.listWorkspaces()[0]!.id;
    const ids: SessionId[] = [];
    for (let i = 0; i < 21; i++) {
      const x = (await core.dispatch('session.create', { workspace: ws, name: `x${i}` })) as Session;
      ids.push(x.id);
      await core.dispatch('session.close', { session: x.id });
      await vi.waitFor(() => expect(existsSync(snapPath(s, x.id))).toBe(true));
    }
    // The 21st agent close pushed the first one out of the list.
    await vi.waitFor(() => expect(existsSync(snapPath(s, ids[0]!))).toBe(false));
    expect(core.model.isListedClosed(ids[0]!)).toBe(false);
    expect(existsSync(snapPath(s, ids[1]!))).toBe(true);

    const other = (await core.dispatch('workspace.create', { name: 'other', cwd: s.proj })) as { id: string };
    const y = (await core.dispatch('session.create', { workspace: other.id, name: 'y' })) as Session;
    await core.dispatch('session.close', { session: y.id });
    await vi.waitFor(() => expect(existsSync(snapPath(s, y.id))).toBe(true));
    await core.dispatch('workspace.close', { workspace: other.id });
    await vi.waitFor(() => expect(existsSync(snapPath(s, y.id))).toBe(false));
  });

  it('types the Claude resume line at the first prompt with restore.enabled false and saves no prompt', async () => {
    const s = dataFolder();
    conversation(s, CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    expect(core.settings().values.restore.enabled).toBe(false);
    const x = await newSession(core, s, 'agent');
    ptyOf(x.id).run('claude --model opus "fix the secret bug"', s.proj);
    await core.host.get(x.id)!.flush();
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    await core.dispatch('session.close', { session: x.id });
    // The entry holds the resume line: the prompt is not saved.
    await vi.waitFor(() => expect(savedClosed(s)[0]?.sessions[0]).toMatchObject({ claudeSession: CLAUDE_ID }));
    expect(savedClosed(s)[0]!.sessions[0]!.restoreLine).toEqual({ line: `claude --model opus --resume ${CLAUDE_ID}`, cwd: s.proj });
    expect(readFileSync(join(s.dataDir, 'state.json'), 'utf8')).not.toContain('secret');

    await core.dispatch('session.reopen', { session: x.id });
    await core.whenReopened();
    expect(ptyOf(x.id).written.join('')).toBe(`claude --model opus --resume ${CLAUDE_ID}\r`);
    expect(core.model.claudeSessionOf(x.id)).toBe(CLAUDE_ID);
  });

  it('saves a closed claude line without its VAR=value words while restore.enabled is false', async () => {
    const s = dataFolder();
    conversation(s, CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    const x = await newSession(core, s, 'agent');
    ptyOf(x.id).run('ANTHROPIC_API_KEY=sk-ant-hidden FOO=1 claude --model opus "fix the secret bug"', s.proj);
    await core.host.get(x.id)!.flush();
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    await core.dispatch('session.close', { session: x.id });
    await vi.waitFor(() => expect(savedClosed(s)[0]?.sessions[0]).toMatchObject({ claudeSession: CLAUDE_ID }));
    expect(savedClosed(s)[0]!.sessions[0]!.restoreLine).toEqual({ line: `claude --model opus --resume ${CLAUDE_ID}`, cwd: s.proj });
    const state = readFileSync(join(s.dataDir, 'state.json'), 'utf8');
    expect(state).not.toContain('sk-ant-hidden');
    expect(state).not.toContain('FOO=1');

    await core.dispatch('session.reopen', { session: x.id });
    await core.whenReopened();
    expect(ptyOf(x.id).written.join('')).toBe(`claude --model opus --resume ${CLAUDE_ID}\r`);
  });

  it('keeps the VAR=value words of a closed claude line while restore.enabled is true', async () => {
    const s = dataFolder();
    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: true\n');
    conversation(s, CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    const x = await newSession(core, s, 'agent');
    ptyOf(x.id).run('FOO=1 claude', s.proj);
    await core.host.get(x.id)!.flush();
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    await core.dispatch('session.close', { session: x.id });
    await vi.waitFor(() => expect(savedClosed(s)[0]?.sessions[0]?.restoreLine).toEqual({ line: `FOO=1 claude --resume ${CLAUDE_ID}`, cwd: s.proj }));
  });

  it("drops the VAR=value words of the closed sessions' lines at a startup with restore turned off, and still resumes", async () => {
    const s = dataFolder();
    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: true\n');
    conversation(s, CLAUDE_ID);
    const { core: first, ptyOf } = await start(s);
    const x = await newSession(first, s, 'agent');
    ptyOf(x.id).run('ANTHROPIC_API_KEY=sk-ant-hidden claude --model opus', s.proj);
    await first.host.get(x.id)!.flush();
    await first.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    await first.dispatch('session.close', { session: x.id });
    await quit(first);
    expect(readFileSync(join(s.dataDir, 'state.json'), 'utf8')).toContain('sk-ant-hidden');

    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    const { core: second, ptyOf: ptyOf2 } = await start(s);
    expect(readFileSync(join(s.dataDir, 'state.json'), 'utf8')).not.toContain('sk-ant-hidden');
    expect(savedClosed(s)[0]!.sessions[0]!.restoreLine).toEqual({ line: `claude --model opus --resume ${CLAUDE_ID}`, cwd: s.proj });

    await second.dispatch('session.reopen', { session: x.id });
    await second.whenReopened();
    expect(ptyOf2(x.id).written.join('')).toBe(`claude --model opus --resume ${CLAUDE_ID}\r`);
  });

  it("drops the VAR=value words of the closed sessions' lines when restore is turned off while Mindal runs, and still resumes", async () => {
    const s = dataFolder();
    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: true\n');
    conversation(s, CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    const x = await newSession(core, s, 'agent');
    ptyOf(x.id).run('ANTHROPIC_API_KEY=sk-ant-hidden claude --model opus', s.proj);
    await core.host.get(x.id)!.flush();
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    await core.dispatch('session.close', { session: x.id });
    await vi.waitFor(() => expect(readFileSync(join(s.dataDir, 'state.json'), 'utf8')).toContain('sk-ant-hidden'));

    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    await vi.waitFor(() => expect(core.model.closedEntry({ session: x.id }).sessions[0]!.restoreLine?.line).toBe(`claude --model opus --resume ${CLAUDE_ID}`), {
      timeout: 5000,
    });
    // The rewrite schedules a save: state.json no longer holds the line as typed.
    await vi.waitFor(() => expect(readFileSync(join(s.dataDir, 'state.json'), 'utf8')).not.toContain('sk-ant-hidden'));
    expect(savedClosed(s)[0]!.sessions[0]!.restoreLine).toEqual({ line: `claude --model opus --resume ${CLAUDE_ID}`, cwd: s.proj });

    await core.dispatch('session.reopen', { session: x.id });
    await core.whenReopened();
    expect(ptyOf(x.id).written.join('')).toBe(`claude --model opus --resume ${CLAUDE_ID}\r`);
  });

  it('records the resume line of an exec session whose program is claude, and the reopened shell types it', async () => {
    const s = dataFolder();
    conversation(s, CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    const x = await newSession(core, s, 'agent', { exec: 'FOO=1 claude --model opus "fix the secret bug"' });
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    await core.dispatch('session.close', { session: x.id });
    // Restore is off: the recorded line has no VAR=value words and no prompt (the session's
    // `exec` field keeps its command as every saved exec session does).
    await vi.waitFor(() => expect(savedClosed(s)[0]?.sessions[0]?.restoreLine).toEqual({ line: `claude --model opus --resume ${CLAUDE_ID}`, cwd: s.proj }));

    const back = (await core.dispatch('session.reopen', { session: x.id })) as Session;
    expect(back).toMatchObject({ mode: 'shell', exec: null });
    await core.whenReopened();
    expect(ptyOf(x.id).written.join('')).toBe(`claude --model opus --resume ${CLAUDE_ID}\r`);
  });

  it('records no exec line without a Claude id of this run, nor for another program', async () => {
    const s = dataFolder();
    const { core } = await start(s);
    const noId = await newSession(core, s, 'no-id', { exec: 'claude' });
    const other = await newSession(core, s, 'other', { exec: 'npm run dev' });
    await core.dispatch('session.setBar', { session: other.id, items: [], claudeSession: CLAUDE_ID });
    await core.dispatch('session.close', { session: noId.id });
    await core.dispatch('session.close', { session: other.id });
    expect(core.model.closedEntry({ session: noId.id }).sessions[0]!.restoreLine).toBeUndefined();
    expect(core.model.closedEntry({ session: other.id }).sessions[0]!.restoreLine).toBeUndefined();
  });

  it('records no line for a claude killed from outside, but keeps one stopped by the job control', async () => {
    const s = dataFolder();
    conversation(s, CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    const killed = await newSession(core, s, 'killed');
    const stopped = await newSession(core, s, 'stopped');
    const stopCode = [...JOB_STOP_EXIT_CODES][0]; // undefined on Windows: no job control
    for (const [x, code] of [
      [killed, 137],
      [stopped, stopCode],
    ] as const) {
      if (code === undefined) continue;
      const pty = ptyOf(x.id);
      pty.run('claude', s.proj);
      await core.host.get(x.id)!.flush();
      await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
      pty.output(`\x1b]133;D;${code};${pty.nonce}\x07\x1b]133;A\x07$ `);
      await core.host.get(x.id)!.flush();
      await core.dispatch('session.close', { session: x.id });
    }
    expect(core.model.closedEntry({ session: killed.id }).sessions[0]!.restoreLine).toBeUndefined();
    if (stopCode === undefined) return;
    expect(core.model.closedEntry({ session: stopped.id }).sessions[0]!.restoreLine).toEqual({ line: `claude --resume ${CLAUDE_ID}`, cwd: s.proj });
  });

  // No job control on Windows: no exit code means "stopped".
  it.skipIf(JOB_STOP_EXIT_CODES.size === 0)('keeps the line of a claude stopped by the job control across later commands and an fg, until the resumed job ends', async () => {
    const s = dataFolder();
    conversation(s, CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    const stopCode = [...JOB_STOP_EXIT_CODES][0]!;
    const end = async (id: SessionId, code: number): Promise<void> => {
      const pty = ptyOf(id);
      pty.output(`\x1b]133;D;${code};${pty.nonce}\x07\x1b]133;A\x07$ `);
      await core.host.get(id)!.flush();
    };
    const runLine = async (id: SessionId, line: string): Promise<void> => {
      ptyOf(id).run(line, s.proj);
      await core.host.get(id)!.flush();
    };
    // Stopped, `ls`, then `fg` (still running at the close), and stopped, then `ls` (closed while stopped).
    const resumed = await newSession(core, s, 'resumed');
    const stopped = await newSession(core, s, 'stopped');
    // Stopped, `ls`, `fg`, and the resumed job ended: nothing to resume.
    const ended = await newSession(core, s, 'ended');
    for (const x of [resumed, stopped, ended]) {
      await runLine(x.id, 'claude --model opus');
      await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
      await end(x.id, stopCode);
      await runLine(x.id, 'ls');
      await end(x.id, 0);
    }
    await runLine(resumed.id, 'fg');
    await runLine(ended.id, 'fg');
    await end(ended.id, 0);
    for (const x of [resumed, stopped, ended]) await core.dispatch('session.close', { session: x.id });
    const line = { line: `claude --model opus --resume ${CLAUDE_ID}`, cwd: s.proj };
    expect(core.model.closedEntry({ session: resumed.id }).sessions[0]!.restoreLine).toEqual(line);
    expect(core.model.closedEntry({ session: stopped.id }).sessions[0]!.restoreLine).toEqual(line);
    expect(core.model.closedEntry({ session: ended.id }).sessions[0]!.restoreLine).toBeUndefined();
  });

  it.skipIf(JOB_STOP_EXIT_CODES.size === 0)("resumes a stopped claude's conversation, not that of a later claude that ended", async () => {
    const s = dataFolder();
    conversation(s, CLAUDE_ID);
    conversation(s, OTHER_CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    const x = await newSession(core, s, 'agent');
    const pty = ptyOf(x.id);
    const end = async (code: number): Promise<void> => {
      pty.output(`\x1b]133;D;${code};${pty.nonce}\x07\x1b]133;A\x07$ `);
      await core.host.get(x.id)!.flush();
    };
    // Claude A stopped by Ctrl+Z, then Claude B runs, reports its id and exits.
    pty.run('claude --model opus', s.proj);
    await core.host.get(x.id)!.flush();
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    await end([...JOB_STOP_EXIT_CODES][0]!);
    pty.run('claude', s.proj);
    await core.host.get(x.id)!.flush();
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: OTHER_CLAUDE_ID });
    await end(0);
    expect(core.model.claudeSessionOf(x.id)).toBe(OTHER_CLAUDE_ID);
    await core.dispatch('session.close', { session: x.id });
    const saved = core.model.closedEntry({ session: x.id }).sessions[0]!;
    expect(saved.restoreLine).toEqual({ line: `claude --model opus --resume ${CLAUDE_ID}`, cwd: s.proj });
    expect(saved.claudeSession).toBe(CLAUDE_ID);

    await core.dispatch('session.reopen', { session: x.id });
    await core.whenReopened();
    expect(ptyOf(x.id).written.join('')).toBe(`claude --model opus --resume ${CLAUDE_ID}\r`);
    expect(core.model.claudeSessionOf(x.id)).toBe(CLAUDE_ID);
  });

  it('forgets the previous Claude id at a new claude line that restore.commands does not keep', async () => {
    const s = dataFolder();
    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  commands: [npm]\n');
    conversation(s, CLAUDE_ID);
    const { core, ptyOf } = await start(s);
    const x = await newSession(core, s, 'agent');
    ptyOf(x.id).run('claude', s.proj);
    await core.host.get(x.id)!.flush();
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    // That Claude ended without its SessionEnd hook; a new one starts and has not reported yet.
    ptyOf(x.id).run('claude', s.proj);
    await core.host.get(x.id)!.flush();
    expect(core.model.claudeSessionOf(x.id)).toBeNull();
    await core.dispatch('session.close', { session: x.id });
    await vi.waitFor(() => expect(savedClosed(s)[0]?.sessions[0]).toBeDefined());
    expect(savedClosed(s)[0]!.sessions[0]!.restoreLine ?? null).toBeNull();
  });

  it('types no Claude line without its conversation file, nor any other line, and a claude attach line as it was', async () => {
    const s = dataFolder();
    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: true\n  commands: [claude, npm]\n');
    const { core, ptyOf } = await start(s);
    const noFile = await newSession(core, s, 'no-file');
    ptyOf(noFile.id).run('claude', s.proj);
    await core.host.get(noFile.id)!.flush();
    await core.dispatch('session.setBar', { session: noFile.id, items: [], claudeSession: CLAUDE_ID });
    const npm = await newSession(core, s, 'npm');
    ptyOf(npm.id).run('npm run dev', s.proj);
    await vi.waitFor(() => expect(core.model.restoreLineOf(npm.id)?.line).toBe('npm run dev'));
    const attach = await newSession(core, s, 'attach');
    ptyOf(attach.id).run('claude attach 3f2a9c', s.proj);
    await core.host.get(attach.id)!.flush();
    for (const id of [noFile.id, npm.id, attach.id]) await core.dispatch('session.close', { session: id });

    for (const id of [noFile.id, npm.id, attach.id]) await core.dispatch('session.reopen', { session: id });
    await core.whenReopened();
    expect(ptyOf(noFile.id).written.join('')).toBe('');
    expect(ptyOf(npm.id).written.join('')).toBe('');
    expect(ptyOf(attach.id).written.join('')).toBe('claude attach 3f2a9c\r');
  });

  it('types nothing when the user ran a command in the reopened session first', async () => {
    const s = dataFolder();
    conversation(s, CLAUDE_ID);
    const { core, ptyOf, ptys } = await start(s);
    const x = await newSession(core, s, 'agent');
    ptyOf(x.id).run('claude', s.proj);
    await core.host.get(x.id)!.flush();
    await core.dispatch('session.setBar', { session: x.id, items: [], claudeSession: CLAUDE_ID });
    await core.dispatch('session.close', { session: x.id });
    // The new shell shows no prompt of its own: the user runs a command at its first one.
    FakePty.autoPrompt = false;
    await core.dispatch('session.reopen', {});
    const pty = ptyOf(x.id);
    expect(ptys.at(-1)).toBe(pty);
    pty.run('ls', s.proj);
    await core.whenReopened();
    expect(pty.written.join('')).toBe('');
  });

  it('reopens a session closed before a restart with its old output', async () => {
    const s = dataFolder();
    const { core: first, ptyOf } = await start(s);
    const x = await newSession(first, s, 'x');
    ptyOf(x.id).output('from the first run\r\n');
    await first.dispatch('session.close', { session: x.id });
    await quit(first);
    expect(existsSync(snapPath(s, x.id))).toBe(true);

    const { core: second } = await start(s);
    expect(existsSync(snapPath(s, x.id))).toBe(true);
    const back = (await second.dispatch('session.reopen', {})) as Session;
    expect(back.id).toBe(x.id);
    const text = await screen(second, x.id);
    expect(text).toContain('from the first run');
    expect(text).toContain(reopenSeparator(NOW));
  });
});
