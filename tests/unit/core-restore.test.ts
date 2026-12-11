// The command line a restart types again: the core keeps the line a session's shell reports
// (OSC 633 E before OSC 133 C) when `restore.commands` lists its program, with the folder it runs
// in and, for `claude`, the Claude session id, and saves them in `state.json`. Over a core with a
// fake PTY backend.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import type { SessionId } from '../../src/core/protocol';

const ID1 = '11111111-2222-4333-8444-555555555555';
const ID2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';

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
    // A shell that is killed may still print its command end: the core must not count it.
    this.output('\x1b]133;D;129\x07\x1b]133;A\x07');
    this.exit(129);
  }
  exit(exitCode: number): void {
    for (const l of this.exitListeners.splice(0)) l({ exitCode });
  }
  async foreground(): Promise<string | null | undefined> {
    return null;
  }
  output(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
  /** The shell runs a line: its folder and prompt, then the line (OSC 633 E) and its start. */
  run(line: string, cwd: string): void {
    const escaped = line.replace(/\\/g, '\\\\').replace(/;/g, '\\x3b');
    this.output(`\x1b]7;file://host${cwd}\x07\x1b]133;A\x07$ \x1b]133;B\x07\x1b]633;E;${escaped}\x07\x1b]133;C\x07`);
  }
  /** The line ends and the prompt comes back. */
  end(): void {
    this.output('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
  }
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(settings?: string): Promise<{ core: Core; dataDir: string; pty: FakePty; id: SessionId }> {
  const root = mkdtempSync(join(tmpdir(), 'mindal-restore-'));
  roots.push(root);
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  mkdirSync(home);
  mkdirSync(dataDir);
  if (settings !== undefined) writeFileSync(join(dataDir, 'settings.yaml'), settings);
  const ptys: FakePty[] = [];
  const backend: PtyBackend = {
    spawn: (_options: PtySpawnOptions) => {
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
  };
  const core = await startCore({
    dataDir,
    home,
    backend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    saveDebounceMs: 5,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  return { core, dataDir, pty: ptys[0]!, id: core.model.listSessions(undefined)[0]!.id };
}

interface SavedFields {
  restoreLine?: { line: string; cwd: string };
  claudeSession?: string;
}

/** The session's restore fields in `state.json` as written last. */
function savedFields(dataDir: string, id: SessionId): SavedFields {
  const state = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8')) as { sessions: Array<SavedFields & { id: string }> };
  const s = state.sessions.find((x) => x.id === id)!;
  return { ...(s.restoreLine ? { restoreLine: s.restoreLine } : {}), ...(s.claudeSession ? { claudeSession: s.claudeSession } : {}) };
}

describe('the restore line in the core', () => {
  it('keeps a listed line with its folder while it runs, saved in state.json; its end clears it', async () => {
    const { core, dataDir, pty, id } = await setup();
    pty.run('claude --model opus "fix; it"', '/w/p');
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)).toEqual({ line: 'claude --model opus "fix; it"', cwd: '/w/p' }));
    await vi.waitFor(() => expect(savedFields(dataDir, id)).toEqual({ restoreLine: { line: 'claude --model opus "fix; it"', cwd: '/w/p' } }));
    // The status line reports the Claude session id: saved too.
    await core.dispatch('session.setBar', { session: id, items: [], claudeSession: ID1 });
    await vi.waitFor(() => expect(savedFields(dataDir, id).claudeSession).toBe(ID1));
    pty.end();
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)).toBeNull());
    await vi.waitFor(() => expect(savedFields(dataDir, id)).toEqual({ claudeSession: ID1 }));
  });

  it('a claude line sets the Claude session id it names, or clears it until a report', async () => {
    const { core, pty, id } = await setup();
    await core.dispatch('session.setBar', { session: id, items: [], claudeSession: ID1 });
    pty.run(`claude --resume ${ID2}`, '/w');
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)?.line).toBe(`claude --resume ${ID2}`));
    expect(core.model.claudeSessionOf(id)).toBe(ID2);
    pty.end();
    pty.run('claude', '/w');
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)?.line).toBe('claude'));
    expect(core.model.claudeSessionOf(id)).toBeNull();
    pty.end();
    pty.run(`claude --session-id ${ID1} "go"`, '/w');
    await vi.waitFor(() => expect(core.model.claudeSessionOf(id)).toBe(ID1));
  });

  it('keeps no line for unlisted programs, chained lines, claude -p, other subcommands or a shell without E', async () => {
    const { core, pty, id } = await setup();
    await core.dispatch('session.setBar', { session: id, items: [], claudeSession: ID1 });
    for (const line of ['vim notes', 'cd x && claude', 'claude -p "hi"', 'claude mcp list']) {
      pty.run(line, '/w');
      await core.host.get(id)!.flush();
      expect(core.model.restoreLineOf(id), line).toBeNull();
      pty.end();
    }
    // A C without an E (a shell that reports no line) keeps none either.
    pty.output('\x1b]133;A\x07$ \x1b]133;C\x07');
    await core.host.get(id)!.flush();
    expect(core.model.restoreLineOf(id)).toBeNull();
    // A line that is not kept leaves the Claude session id alone.
    expect(core.model.claudeSessionOf(id)).toBe(ID1);
    // A kept line, then a line that is not: the second replaces the first (they cannot overlap).
    pty.end();
    pty.run('claude attach a1b2c3d4', '/w');
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)?.line).toBe('claude attach a1b2c3d4'));
  });

  it('follows restore.commands', async () => {
    const { core, pty, id } = await setup('restore:\n  commands: [htop, cc]\n');
    pty.run('claude', '/w');
    await core.host.get(id)!.flush();
    expect(core.model.restoreLineOf(id)).toBeNull();
    pty.end();
    pty.run('cc --model opus', '/w');
    await vi.waitFor(() => expect(core.model.restoreLineOf(id)).toEqual({ line: 'cc --model opus', cwd: '/w' }));
    // An alias line is no claude line: the Claude session id is not touched.
    expect(core.model.claudeSessionOf(id)).toBeNull();
  });

  it('a shutdown keeps the running line in state.json: what the killed shells print does not count', async () => {
    const { core, dataDir, pty, id } = await setup();
    pty.run('claude --model opus', '/w/p');
    await core.host.get(id)!.flush(); // the line starts before Claude reports
    await core.dispatch('session.setBar', { session: id, items: [], claudeSession: ID1 });
    await core.shutdown();
    cores.splice(cores.indexOf(core), 1);
    expect(savedFields(dataDir, id)).toEqual({ restoreLine: { line: 'claude --model opus', cwd: '/w/p' }, claudeSession: ID1 });
  });

  it('an exited session keeps neither', async () => {
    const { core, dataDir, pty, id } = await setup();
    pty.run('claude', '/w');
    await core.host.get(id)!.flush();
    await core.dispatch('session.setBar', { session: id, items: [], claudeSession: ID1 });
    await vi.waitFor(() => expect(savedFields(dataDir, id).claudeSession).toBe(ID1));
    pty.output('\x1b]133;D;0\x07');
    // The shell itself exits (not a kill).
    pty.exit(0);
    await vi.waitFor(() => expect(core.model.getSession(id)?.state).toBe('exited'));
    await vi.waitFor(() => expect(savedFields(dataDir, id)).toEqual({}));
  });
});
