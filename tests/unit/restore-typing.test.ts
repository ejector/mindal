// Typing the saved line after a restart: a core started over the state of the last run types each
// restored shell's saved line once its shell is ready, when `restore.enabled` is true (a `claude`
// line as its resume line, only with a saved Claude id that has a conversation file); a taken line
// and its Claude id stay until that decision, every other saved line and Claude id is dropped at
// startup. Over cores with a fake backend, a temp data folder and a temp Claude config folder.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import { HostedSession } from '../../src/core/session-host';
import { MindalError } from '../../src/core/protocol';
import type { SessionId } from '../../src/core/protocol';
import { FakeBackend, type FakeProcess } from '../fake-backend';

const ID1 = '11111111-2222-4333-8444-555555555555';
const ID2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';

/** A shell Mindal injects (its prompt marks are what the saved lines wait for); the fake backend plays it. */
const SHELL = '/bin/bash';

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Setup {
  root: string;
  dataDir: string;
  config: string;
  /** The project folder (real path) the lines run in. */
  proj: string;
}

function makeRoot(): Setup {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-rt-')));
  roots.push(root);
  const dataDir = join(root, 'data');
  const config = join(root, 'claude');
  // The folder as the session reports it back from OSC 7: on Windows with `/` (`C:/Users/…`).
  const proj = process.platform === 'win32' ? join(root, 'proj').replace(/\\/g, '/') : join(root, 'proj');
  for (const dir of [dataDir, config, proj, join(root, 'home')]) mkdirSync(dir);
  return { root, dataDir, config, proj };
}

function writeSettings(s: Setup, enabled: boolean, commands?: string): void {
  writeFileSync(join(s.dataDir, 'settings.yaml'), `restore:\n  enabled: ${enabled}\n${commands ? `  commands: ${commands}\n` : ''}`);
}

/** A conversation file of Claude for the project folder (or another folder). */
function conversation(s: Setup, id: string, folder = s.proj): void {
  const dir = join(s.config, 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), '{"type":"user"}\n');
}

/**
 * Starts a core over the setup's data folder; its one session's (first) PTY. With `prompt` false,
 * the shells show no prompt until the test outputs one.
 */
async function launch(s: Setup, prompt = true, shell = SHELL): Promise<{ core: Core; program: FakeProcess; id: SessionId; programs: FakeProcess[] }> {
  const backend = new FakeBackend((process) => prompt && void process.prompt());
  const core = await startCore({
    dataDir: s.dataDir,
    home: join(s.root, 'home'),
    claudeConfigDir: s.config,
    backend,
    shellOverride: shell,
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    saveDebounceMs: 5,
    host: { killGraceMs: 10, readyQuietMs: 5, integratedReadyQuietMs: 5, promptSettleMs: 1 },
  });
  cores.push(core);
  const id = core.model.listSessions(undefined)[0]!.id;
  const programs = backend.started;
  const program = programs[0]!;
  // Its first prompt comes before any line the test runs (a later A would end that line).
  if (prompt) await core.host.get(id)!.whenReady(1000, true);
  return { core, program, id, programs };
}

async function quit(core: Core): Promise<void> {
  cores.splice(cores.indexOf(core), 1);
  await core.shutdown();
}

/** What the core typed into the PTY (after the restart): all of it once the saved lines are decided. */
async function typedAfterRestore(core: Core, program: FakeProcess): Promise<string> {
  await core.whenRestored();
  return program.written.join('');
}

/** The session's restore fields in `state.json` as written last. */
function savedFields(s: Setup, id: SessionId): { restoreLine?: unknown; claudeSession?: unknown } {
  const state = JSON.parse(readFileSync(join(s.dataDir, 'state.json'), 'utf8')) as {
    sessions: Array<{ id: string; restoreLine?: unknown; claudeSession?: unknown }>;
  };
  const found = state.sessions.find((x) => x.id === id)!;
  return { ...(found.restoreLine ? { restoreLine: found.restoreLine } : {}), ...(found.claudeSession ? { claudeSession: found.claudeSession } : {}) };
}

/** A first run: `line` runs in the session (with a Claude report of `report`) when the app quits. */
async function firstRun(s: Setup, line: string, report?: string): Promise<SessionId> {
  const { core, program, id } = await launch(s);
  program.run(line, s.proj);
  await vi.waitFor(() => expect(core.model.restoreLineOf(id)?.line).toBe(line));
  if (report) await core.dispatch('session.setBar', { session: id, items: [], claudeSession: report });
  await quit(core);
  return id;
}

describe('typing the saved line after a restart', () => {
  it('types a claude line as its resume line, with the reported id that has a conversation file', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const id = await firstRun(s, 'claude --model opus "fix it"', ID1);
    conversation(s, ID1);
    const { core, program } = await launch(s);
    // Kept until the decision; a typed line then replaces itself when the shell reports it.
    expect(savedFields(s, id)).toEqual({ restoreLine: { line: 'claude --model opus "fix it"', cwd: s.proj }, claudeSession: ID1 });
    expect(await typedAfterRestore(core, program)).toBe(`claude --model opus --resume ${ID1}\r`);
    // Typed: the saved line is used up, its Claude id kept for the resumed conversation.
    expect(core.model.restoreLineOf(id)).toBeNull();
    expect(core.model.claudeSessionOf(id)).toBe(ID1);
    program.run(`claude --model opus --resume ${ID1}`, s.proj);
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)?.line).toBe(`claude --model opus --resume ${ID1}`));
    expect(core.model.claudeSessionOf(id)).toBe(ID1);
  });

  it('a typed line the shell never reports is not typed again at the next launch', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const id = await firstRun(s, 'htop');
    const second = await launch(s);
    expect(await typedAfterRestore(second.core, second.program)).toBe('htop\r');
    expect(second.core.model.restoreLineOf(id)).toBeNull();
    await vi.waitFor(() => expect(savedFields(s, id)).toEqual({})); // saved after the debounce
    await quit(second.core);
    const third = await launch(s);
    expect(await typedAfterRestore(third.core, third.program)).toBe('');
  });

  it('finds the conversation file in another project folder (ids are unique)', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    await firstRun(s, 'claude --model opus', ID1);
    conversation(s, ID1, join(s.proj, '.claude', 'worktrees', 'feature'));
    const { core, program } = await launch(s);
    expect(await typedAfterRestore(core, program)).toBe(`claude --model opus --resume ${ID1}\r`);
  });

  it('types nothing for a saved claude -w/--worktree line, and drops it', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const first = await launch(s);
    await quit(first.core);
    // Saved by an older version, which kept such lines.
    const file = join(s.dataDir, 'state.json');
    const state = JSON.parse(readFileSync(file, 'utf8')) as { sessions: Array<{ id: string; restoreLine?: unknown; claudeSession?: unknown }> };
    state.sessions[0]!.restoreLine = { line: 'claude -w feature', cwd: s.proj };
    state.sessions[0]!.claudeSession = ID1;
    writeFileSync(file, JSON.stringify(state));
    conversation(s, ID1, join(s.proj, '.claude', 'worktrees', 'feature'));
    const { core, program, id } = await launch(s);
    expect(await typedAfterRestore(core, program)).toBe('');
    expect(core.model.restoreLineOf(id)).toBeNull();
    expect(core.model.claudeSessionOf(id)).toBeNull();
  });

  it('comes back again after a second restart with no message in between: the id from the line\'s own --resume', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    await firstRun(s, 'claude --model opus', ID1);
    conversation(s, ID1);
    const second = await launch(s);
    const resumed = `claude --model opus --resume ${ID1}`;
    expect(await typedAfterRestore(second.core, second.program)).toBe(`${resumed}\r`);
    // The shell reports the typed line; Claude reports nothing before the quit.
    second.program.run(resumed, s.proj);
    await vi.waitFor(() => expect(second.core.model.restoreLineOf(second.id)?.line).toBe(resumed));
    expect(second.core.model.claudeSessionOf(second.id)).toBe(ID1);
    await quit(second.core);
    expect(savedFields(s, second.id)).toEqual({ restoreLine: { line: resumed, cwd: s.proj }, claudeSession: ID1 });
    const third = await launch(s);
    expect(await typedAfterRestore(third.core, third.program)).toBe(`${resumed}\r`);
  });

  it('a line naming its own session (--resume, no report) comes back with that id', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    await firstRun(s, `claude --resume ${ID2}`);
    conversation(s, ID2);
    const { core, program } = await launch(s);
    expect(await typedAfterRestore(core, program)).toBe(`claude --resume ${ID2}\r`);
  });

  it('types nothing for a claude line without an id or without a conversation file, and drops the id', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    await firstRun(s, 'claude --model opus');
    const noId = await launch(s);
    expect(await typedAfterRestore(noId.core, noId.program)).toBe('');
    expect(noId.core.model.restoreLineOf(noId.id)).toBeNull();
    await quit(noId.core);

    const t = makeRoot();
    writeSettings(t, true);
    const id = await firstRun(t, 'claude', ID1); // Claude reported an id but got no message: no file
    conversation(t, ID2);
    const noFile = await launch(t);
    expect(await typedAfterRestore(noFile.core, noFile.program)).toBe('');
    expect(noFile.core.model.restoreLineOf(id)).toBeNull();
    expect(noFile.core.model.claudeSessionOf(id)).toBeNull();
    await vi.waitFor(() => expect(savedFields(t, id)).toEqual({})); // saved after the debounce
  });

  it('types nothing for a program the user exited before quitting', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const first = await launch(s);
    first.program.run('claude', s.proj);
    await vi.waitFor(() => expect(first.core.model.restoreLineOf(first.id)).not.toBeNull());
    await first.core.dispatch('session.setBar', { session: first.id, items: [], claudeSession: ID1 });
    first.program.endLine();
    await vi.waitFor(() => expect(first.core.model.restoreLineOf(first.id)).toBeNull());
    await quit(first.core);
    conversation(s, ID1);
    const { core, program, id } = await launch(s);
    expect(await typedAfterRestore(core, program)).toBe('');
    expect(core.model.restoreLineOf(id)).toBeNull();
    // The Claude id the exited claude left is dropped as well: the new shell does not hold it.
    expect(core.model.claudeSessionOf(id)).toBeNull();
  });

  it('with restore off types nothing and drops the line, so turning it on later types nothing either', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const id = await firstRun(s, 'claude', ID1);
    conversation(s, ID1);
    expect(savedFields(s, id)).toEqual({ restoreLine: { line: 'claude', cwd: s.proj }, claudeSession: ID1 });
    writeSettings(s, false);
    const off = await launch(s);
    expect(await typedAfterRestore(off.core, off.program)).toBe('');
    await vi.waitFor(() => expect(savedFields(s, id)).toEqual({})); // saved after the debounce
    await quit(off.core);
    writeSettings(s, true);
    const on = await launch(s);
    expect(await typedAfterRestore(on.core, on.program)).toBe('');
    expect(on.core.model.restoreLineOf(id)).toBeNull();
  });

  it('types a claude attach line and another listed program\'s line as they were typed', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[claude, htop]');
    await firstRun(s, 'claude attach a1b2c3d4');
    const attach = await launch(s);
    expect(await typedAfterRestore(attach.core, attach.program)).toBe('claude attach a1b2c3d4\r');
    attach.program.run('FOO=1 htop -d 5', s.proj);
    await vi.waitFor(() => expect(attach.core.model.restoreLineOf(attach.id)?.line).toBe('FOO=1 htop -d 5'));
    await quit(attach.core);
    const htop = await launch(s);
    expect(await typedAfterRestore(htop.core, htop.program)).toBe('FOO=1 htop -d 5\r');
  });

  it('types into a locked session of an agent as well', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const first = await launch(s);
    const ws = first.core.model.listWorkspaces()[0]!;
    const owner = first.core.model.createSession({ workspace: ws.id });
    const locked = first.core.model.createSession({ workspace: ws.id, owner: owner.id, userInput: 'locked' });
    expect(locked.userInput).toBe('locked');
    await quit(first.core);
    // The locked session's shell ran htop when the app quit.
    const state = JSON.parse(readFileSync(join(s.dataDir, 'state.json'), 'utf8')) as { sessions: Array<{ id: string; restoreLine?: unknown }> };
    state.sessions.find((x) => x.id === locked.id)!.restoreLine = { line: 'htop', cwd: s.proj };
    writeFileSync(join(s.dataDir, 'state.json'), JSON.stringify(state));
    const backend = new FakeBackend((process) => void process.prompt());
    const programs = backend.started;
    const core = await startCore({
      dataDir: s.dataDir,
      home: join(s.root, 'home'),
      claudeConfigDir: s.config,
      backend,
      shellOverride: SHELL,
      shellEnv: {},
      loginEnv: {},
      snapshotIntervalMs: 60_000,
      saveDebounceMs: 5,
      host: { killGraceMs: 10, readyQuietMs: 5, integratedReadyQuietMs: 5, promptSettleMs: 1 },
    });
    cores.push(core);
    await core.whenRestored();
    const index = core.model.listSessions(undefined).findIndex((x) => x.id === locked.id);
    expect(core.model.getSession(locked.id)?.userInput).toBe('locked');
    await vi.waitFor(() => expect(programs[index]!.written.join('')).toBe('htop\r'));
    expect(programs.filter((_, i) => i !== index).map((p) => p.written.join(''))).toEqual(['', '']);
  });
});

describe('the saved line until the decision', () => {
  it('a quit before the restored shell\'s first prompt keeps the line and its Claude id for the next launch', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const id = await firstRun(s, 'claude --model opus', ID1);
    conversation(s, ID1);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writeLine = vi.spyOn(HostedSession.prototype, 'writeLine');
    try {
      const second = await launch(s, false);
      // The resume line is decided and waits in the session's input for the first prompt.
      await vi.waitFor(() => expect(writeLine).toHaveBeenCalledWith(`claude --model opus --resume ${ID1}`, expect.anything()));
      const shutdown = quit(second.core);
      // The prompt comes while the shutdown runs: nothing is typed once it has started.
      second.program.prompt();
      await shutdown;
      await second.core.whenRestored();
      expect(second.program.written.join('')).toBe('');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      writeLine.mockRestore();
    }
    expect(savedFields(s, id)).toEqual({ restoreLine: { line: 'claude --model opus', cwd: s.proj }, claudeSession: ID1 });
    const third = await launch(s);
    expect(await typedAfterRestore(third.core, third.program)).toBe(`claude --model opus --resume ${ID1}\r`);
  });

  it('waits for a prompt mark: a startup file that waits for input in a quiet shell gets nothing typed', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    await firstRun(s, 'htop');
    const writeLine = vi.spyOn(HostedSession.prototype, 'writeLine');
    try {
      const { core, program, id } = await launch(s, false);
      await vi.waitFor(() => expect(writeLine).toHaveBeenCalledWith('htop', expect.anything()));
      // A startup file asks a question: output, then quiet, with no prompt mark.
      program.output('Update now? [Y/n] ');
      const hosted = core.host.get(id)!;
      await hosted.whenReady(1000); // ready through the quiet fallback
      // Still no prompt mark (a zero timeout checks the state now), so the line still waits.
      await expect(hosted.whenReady(0, true)).rejects.toThrow(MindalError);
      expect(program.written.join('')).toBe('');
      // The question is answered (by the user) and the shell shows its first prompt.
      program.prompt();
      expect(await typedAfterRestore(core, program)).toBe('htop\r');
    } finally {
      writeLine.mockRestore();
    }
  });

  it('agent input does not wait behind a saved line waiting for its prompt mark', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    await firstRun(s, 'htop');
    const writeLine = vi.spyOn(HostedSession.prototype, 'writeLine');
    try {
      const { core, program, id } = await launch(s, false);
      await vi.waitFor(() => expect(writeLine).toHaveBeenCalledWith('htop', expect.anything()));
      program.output('Update now? [Y/n] ');
      // The quiet fallback makes the session ready for an agent; the saved line still waits.
      await core.host.get(id)!.write('y');
      expect(program.written.join('')).toBe('y');
      program.prompt();
      expect(await typedAfterRestore(core, program)).toBe('yhtop\r');
    } finally {
      writeLine.mockRestore();
    }
  });

  it('types nothing into a shell Mindal does not inject (it shows no prompt mark), and drops the line', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const id = await firstRun(s, 'htop');
    const { core, program } = await launch(s, true, '/bin/sh');
    expect(await typedAfterRestore(core, program)).toBe('');
    expect(core.model.restoreLineOf(id)).toBeNull();
    await vi.waitFor(() => expect(savedFields(s, id)).toEqual({})); // saved after the debounce
  });

  it('keeps the line the user started again before the saved one was typed', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const id = await firstRun(s, 'htop');
    const { core, program } = await launch(s, false);
    // The user types the same line before the restored shell's first prompt settles.
    program.run('htop', s.proj);
    await core.whenRestored();
    expect(program.written.join('')).toBe('');
    expect(core.model.restoreLineOf(id)).toEqual({ line: 'htop', cwd: s.proj });
  });

  it('types nothing into a session closed before its first prompt, and logs nothing', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const id = await firstRun(s, 'htop');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { core, program } = await launch(s, false);
      await core.dispatch('session.close', { session: id });
      program.prompt();
      await core.whenRestored();
      expect(program.written.join('')).toBe('');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('types nothing into a shell where the user started a command first, and drops the line and its Claude id', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const id = await firstRun(s, 'claude --model opus', ID1);
    conversation(s, ID1);
    const { core, program } = await launch(s, false);
    // The user runs a command before the restored shell's first prompt settles.
    program.run('ls', s.proj);
    await core.whenRestored();
    expect(program.written.join('')).toBe('');
    expect(core.model.restoreLineOf(id)).toBeNull();
    expect(core.model.claudeSessionOf(id)).toBeNull();
    await vi.waitFor(() => expect(savedFields(s, id)).toEqual({})); // saved after the debounce
  });

  it('types nothing onto what the user typed at the restored shell\'s prompt, and drops the line and its Claude id', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const id = await firstRun(s, 'claude --model opus', ID1);
    conversation(s, ID1);
    const writeLine = HostedSession.prototype.writeLine;
    // The user types (no Enter yet) once the first prompt has shown, before the line is typed.
    const spy = vi.spyOn(HostedSession.prototype, 'writeLine').mockImplementation(async function (this: HostedSession, text, options) {
      await this.whenReady(1000, true);
      this.input('git sta', true);
      return writeLine.call(this, text, options);
    });
    try {
      const { core, program } = await launch(s, false);
      program.prompt();
      await core.whenRestored();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(program.written.join('')).toBe('git sta');
      expect(core.model.restoreLineOf(id)).toBeNull();
      expect(core.model.claudeSessionOf(id)).toBeNull();
      await vi.waitFor(() => expect(savedFields(s, id)).toEqual({})); // saved after the debounce
    } finally {
      spy.mockRestore();
    }
  });

  it('typing before the first prompt mark (a startup question answered) still lets the line be typed', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    await firstRun(s, 'htop');
    const writeLine = vi.spyOn(HostedSession.prototype, 'writeLine');
    try {
      const { core, program, id } = await launch(s, false);
      await vi.waitFor(() => expect(writeLine).toHaveBeenCalledWith('htop', expect.anything()));
      program.output('Update now? [Y/n] ');
      const hosted = core.host.get(id)!;
      hosted.input('y\r', true);
      program.prompt();
      expect(await typedAfterRestore(core, program)).toBe('y\rhtop\r');
    } finally {
      writeLine.mockRestore();
    }
  });

  it('a failed typing drops the line and its Claude id, and is logged', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const id = await firstRun(s, 'claude --model opus', ID1);
    conversation(s, ID1);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writeLine = vi.spyOn(HostedSession.prototype, 'writeLine').mockRejectedValue(new MindalError('timeout', 'not ready'));
    try {
      const { core } = await launch(s);
      await core.whenRestored();
      expect(errors).toHaveBeenCalledTimes(1);
      // One attempt: a shell that showed no prompt mark this time does not wait again next time.
      expect(core.model.restoreLineOf(id)).toBeNull();
      expect(core.model.claudeSessionOf(id)).toBeNull();
      await vi.waitFor(() => expect(savedFields(s, id)).toEqual({})); // saved after the debounce
    } finally {
      errors.mockRestore();
      writeLine.mockRestore();
    }
  });

  it('types nothing for a program removed from restore.commands, and drops its line', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const id = await firstRun(s, 'htop');
    writeSettings(s, true, '[claude]');
    const { core, program } = await launch(s);
    expect(await typedAfterRestore(core, program)).toBe('');
    expect(core.model.restoreLineOf(id)).toBeNull();
    await vi.waitFor(() => expect(savedFields(s, id)).toEqual({})); // saved after the debounce
  });

  it('drops and types nothing for the lines of an exec session and an exited shell', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const first = await launch(s);
    const ws = first.core.model.listWorkspaces()[0]!;
    const exec = first.core.model.createSession({ workspace: ws.id, exec: 'htop' });
    const exited = first.core.model.createSession({ workspace: ws.id });
    await quit(first.core);
    // The exec session ran htop, and the shell had exited with htop's line kept.
    const file = join(s.dataDir, 'state.json');
    const state = JSON.parse(readFileSync(file, 'utf8')) as {
      sessions: Array<{ id: string; state: string; exitCode: number | null; restoreLine?: unknown; claudeSession?: unknown }>;
    };
    for (const x of state.sessions) {
      if (x.id !== exec.id && x.id !== exited.id) continue;
      x.restoreLine = { line: 'htop', cwd: s.proj };
      x.claudeSession = ID1;
    }
    const shell = state.sessions.find((x) => x.id === exited.id)!;
    shell.state = 'exited';
    shell.exitCode = 0;
    writeFileSync(file, JSON.stringify(state));
    const { core, programs } = await launch(s);
    await core.whenRestored();
    expect(programs.map((p) => [p.start.program !== null, p.written.join('')])).toEqual([[true, ''], [false, ''], [false, '']]);
    for (const id of [exec.id, exited.id]) {
      expect(core.model.restoreLineOf(id)).toBeNull();
      expect(core.model.claudeSessionOf(id)).toBeNull();
      await vi.waitFor(() => expect(savedFields(s, id)).toEqual({})); // saved after the debounce
    }
  });
});

describe('turning restore.enabled off', () => {
  it('clears every saved line at once and types none still waiting', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const id = await firstRun(s, 'htop');
    const { core, program, programs } = await launch(s, false);
    const ws = core.model.listWorkspaces()[0]!;
    const other = core.model.createSession({ workspace: ws.id });
    const otherProgram = programs.at(-1)!;
    otherProgram.prompt(); // the restored shell shows none yet: its line still waits
    await core.host.get(other.id)!.whenReady(1000, true);
    otherProgram.run('htop', s.proj);
    await vi.waitFor(() => expect(core.model.restoreLineOf(other.id)?.line).toBe('htop'));
    expect(core.model.restoreLineOf(id)?.line).toBe('htop');
    writeSettings(s, false, '[htop]');
    await vi.waitFor(() => expect(core.model.getSettings().values.restore.enabled).toBe(false));
    expect(core.model.restoreLineOf(id)).toBeNull();
    expect(core.model.restoreLineOf(other.id)).toBeNull();
    program.prompt();
    expect(await typedAfterRestore(core, program)).toBe('');
    await vi.waitFor(() => expect(savedFields(s, other.id)).toEqual({})); // saved after the debounce
  });

  it('a settings file with a problem is not "off": a running shell keeps its line', async () => {
    const s = makeRoot();
    writeSettings(s, true, '[htop]');
    const { core, program, id } = await launch(s);
    program.run('htop', s.proj);
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)?.line).toBe('htop'));
    for (const broken of ['restore:\n  enabled: yes\n', 'restore: [\n', 'restore: on\n']) {
      writeFileSync(join(s.dataDir, 'settings.yaml'), broken);
      await vi.waitFor(() => expect(core.model.getSettings().errors.join()).toMatch(/^settings\.yaml: .*(defaults are|false is) used$/));
      expect(core.model.restoreLineOf(id)?.line).toBe('htop');
      writeSettings(s, true, '[htop]');
      await vi.waitFor(() => expect(core.model.getSettings().errors).toEqual([]));
    }
    writeSettings(s, false, '[htop]');
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)).toBeNull());
  });

  it('a launch whose settings file has a problem types nothing and keeps the saved lines for the next launch', async () => {
    const s = makeRoot();
    writeSettings(s, true);
    const id = await firstRun(s, 'claude --model opus', ID1);
    conversation(s, ID1);
    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: yes\n');
    const broken = await launch(s);
    expect(await typedAfterRestore(broken.core, broken.program)).toBe('');
    expect(savedFields(s, id)).toEqual({ restoreLine: { line: 'claude --model opus', cwd: s.proj }, claudeSession: ID1 });
    await quit(broken.core);
    writeSettings(s, true);
    const fixed = await launch(s);
    expect(await typedAfterRestore(fixed.core, fixed.program)).toBe(`claude --model opus --resume ${ID1}\r`);
  });
});

describe('Core.typeLine', () => {
  it('types once the session is ready, presses Enter, and leaves a blocked status as it is', async () => {
    const s = makeRoot();
    const { core, program, id } = await launch(s);
    await core.dispatch('session.setStatus', { session: id, state: 'blocked' });
    await core.typeLine(id, 'claude');
    expect(program.written.join('')).toBe('claude\r');
    expect(core.model.getSession(id)?.status.state).toBe('blocked');
    await expect(core.typeLine('s_missing' as SessionId, 'x')).rejects.toMatchObject({ code: 'not_found' });
  });
});
