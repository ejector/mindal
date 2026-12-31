// The headless core against real hosts and a clean bash: first launch, dispatch, persistence,
// restore after a restart, corrupt state, history snapshots, and the bundled run-core runner.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { RESTARTED_EXITED_LINE, startCore, type Core, type CoreOptions } from '../../src/core/core';
import type { Session, Workspace } from '../../src/core/protocol';
import { hostedSessions } from '../../src/core/host-files';
import { hostBackend } from '../host-process';
import { endHosts } from '../leftovers';
import { TestProcesses } from '../processes';
import { XtermScreen } from '../screen-check';
import { sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
const SHELL = '/bin/bash --noprofile --norc';
const repoRoot = join(import.meta.dirname, '..', '..');
// realpath: macOS reports /private/var/… for the temp folder.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-core-')));
const home = join(root, 'home');
mkdirSync(home);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const fixedNow = new Date(2026, 11, 7, 15, 30, 0);
const started: Core[] = [];
const processes = new TestProcesses();
let counter = 0;

function newDataDir(): string {
  const dir = join(root, `data-${++counter}`);
  mkdirSync(dir);
  return dir;
}

async function start(dataDir: string, extra: Partial<CoreOptions> = {}): Promise<Core> {
  const core = await startCore({
    backend: hostBackend(dataDir),
    dataDir,
    home,
    shellOverride: SHELL,
    shellEnv: { ...sanitizedEnv(), PS1: '$ ' },
    loginEnv: sanitizedEnv(),
    now: () => fixedNow,
    host: { killGraceMs: 300 },
    ...extra,
  });
  started.push(core);
  return core;
}

async function stop(core: Core): Promise<void> {
  await core.shutdown();
  started.splice(started.indexOf(core), 1);
}

afterEach(async () => {
  for (const core of started.splice(0)) await core.shutdown();
  await processes.endAll();
});

async function call<T>(core: Core, method: string, params?: Record<string, unknown>): Promise<T> {
  return (await core.dispatch(method, params)) as T;
}

async function read(core: Core, session: string): Promise<string> {
  return (await call<{ text: string }>(core, 'session.read', { session })).text;
}

async function waitForText(core: Core, session: string, needle: string | RegExp, timeout = 10_000): Promise<string> {
  return vi.waitFor(
    async () => {
      const text = await read(core, session);
      const found = typeof needle === 'string' ? text.includes(needle) : needle.test(text);
      if (!found) throw new Error(`"${String(needle)}" not in:\n${text}`);
      return text;
    },
    { timeout, interval: 25 },
  );
}

/** Types a command line through the agent API and presses Enter. */
async function run(core: Core, session: string, command: string): Promise<void> {
  await call(core, 'session.write', { session, text: command });
  await call(core, 'session.press', { session, key: 'enter' });
}

async function waitForExit(core: Core, session: string): Promise<Session> {
  return vi.waitFor(
    () => {
      const s = core.model.getSession(session);
      if (s?.state !== 'exited') throw new Error(`${session} is still running`);
      return s;
    },
    { timeout: 10_000, interval: 25 },
  );
}

function savedState(dataDir: string): { workspaces: Workspace[]; sessions: Session[]; retiredIds: string[] } {
  return JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'));
}

describe.runIf(posix)('core (real hosts, clean bash)', () => {
  it('starts like a first launch: workspace default in the home folder with a working shell, saved at once', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir);
    expect(core.corruptStateCopy).toBeNull();
    const [ws, ...others] = await call<Workspace[]>(core, 'workspace.list');
    expect(others).toEqual([]);
    expect(ws).toMatchObject({ name: 'default', cwd: home });
    const [session] = await call<Session[]>(core, 'session.list');
    expect(session).toMatchObject({ name: 'shell', cwd: home, mode: 'shell', owner: 'user', state: 'running' });
    expect(savedState(dataDir).sessions.map((s) => s.id)).toEqual([session!.id]);
    expect(existsSync(join(dataDir, 'shell-integration', 'bash', 'mindal.bash'))).toBe(true);

    await run(core, session!.id, 'echo $((6*7))');
    await waitForText(core, session!.id, /^42$/m);
    expect(await call(core, 'app.ping')).toEqual({ pong: true });

    await stop(core);
    expect(readFileSync(join(dataDir, 'history', `${session!.id}.snap`), 'utf8')).toContain('42');
    expect(savedState(dataDir).sessions[0]).toMatchObject({ id: session!.id, state: 'running' });
  });

  it('answers protocol errors without side effects', async () => {
    const core = await start(newDataDir());
    const [session] = await call<Session[]>(core, 'session.list');
    const id = session!.id;
    await expect(core.dispatch('nope.method')).rejects.toMatchObject({ code: 'invalid_params', message: 'Unknown method: nope.method' });
    await expect(core.dispatch('toString')).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(core.dispatch('session.read', { session: 's_none' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(core.dispatch('session.write', { session: id })).rejects.toMatchObject({ code: 'invalid_params' });

    await call(core, 'session.setStatus', { session: id, state: 'done' });
    await expect(core.dispatch('session.press', { session: id, key: 'nope' })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(core.model.getSession(id)!.status.state).toBe('done');
    expect(core.model.getReported(id)).toBe('done');
    await call(core, 'session.press', { session: id, key: 'space' });
    expect(core.model.getSession(id)!.status.state).toBe('idle');
    expect(core.model.getReported(id)).toBeNull();

    const exited = await call<Session>(core, 'session.create', { workspace: 'default', exec: "sh -c 'exit 0'" });
    await waitForExit(core, exited.id);
    await expect(core.dispatch('session.write', { session: exited.id, text: 'x' })).rejects.toMatchObject({ code: 'exited' });
    await expect(core.dispatch('session.press', { session: exited.id, key: 'enter' })).rejects.toMatchObject({ code: 'exited' });
    expect(await read(core, exited.id)).toContain('[Session exited (code 0)]');
  });

  it('restores shell, exec and exited sessions after a restart, with history, the separator and kept locks', async () => {
    const dataDir = newDataDir();
    const first = await start(dataDir);
    const ws = await call<Workspace>(first, 'workspace.create', { name: 'w', cwd: root });
    const shell = await call<Session>(first, 'session.create', { workspace: ws.id, name: 'main' });
    const exec = await call<Session>(first, 'session.create', { workspace: ws.id, exec: "sh -c 'echo exec-out; sleep 30'" });
    const done = await call<Session>(first, 'session.create', { workspace: ws.id, exec: "sh -c 'echo bye; exit 5'" });
    const locked = await call<Session>(first, 'session.create', { workspace: ws.id, name: 'worker', owner: shell.id });
    const closed = await call<Session>(first, 'session.create', { workspace: ws.id });
    await call(first, 'session.close', { session: closed.id });
    expect(locked.userInput).toBe('locked');

    await run(first, shell.id, 'echo before-$((1+1))');
    await waitForText(first, shell.id, /^before-2$/m);
    await waitForText(first, exec.id, 'exec-out');
    await waitForExit(first, done.id);
    await call(first, 'session.setStatus', { session: shell.id, state: 'done' });
    await stop(first);

    const second = await start(dataDir);
    expect(second.corruptStateCopy).toBeNull();
    expect((await call<Workspace[]>(second, 'workspace.list')).map((w) => w.name)).toEqual(['default', 'w']);
    const sessions = await call<Session[]>(second, 'session.list', { workspace: 'w' });
    expect(sessions.map((s) => s.id)).toEqual([shell.id, exec.id, done.id, locked.id]);
    expect(sessions.every((s) => s.status.state === 'idle')).toBe(true);
    expect(second.model.isIdTaken(closed.id)).toBe(true);
    // Listed for a reopen: its history is kept.
    expect(second.model.isListedClosed(closed.id)).toBe(true);
    expect(existsSync(join(dataDir, 'history', `${closed.id}.snap`))).toBe(true);

    // The shell: old output, the separator, then a new working shell.
    const separator = '── restarted · 2026-12-07 15:30 ──';
    expect(sessions[0]).toMatchObject({ state: 'running', title: '' });
    const shellText = await waitForText(second, shell.id, separator);
    expect(shellText.indexOf('before-2')).toBeLessThan(shellText.indexOf(separator));
    await run(second, shell.id, 'echo after-$((2+2))');
    expect(await waitForText(second, shell.id, /^after-4$/m)).toContain(separator);

    // The exec session that was running: not restarted.
    expect(sessions[1]).toMatchObject({ state: 'exited', exitCode: null });
    const execLines = (await read(second, exec.id)).split('\n');
    expect(execLines).toContain('exec-out');
    expect(execLines.slice(-2)).toEqual([separator, RESTARTED_EXITED_LINE]);
    await expect(second.dispatch('session.write', { session: exec.id, text: 'x' })).rejects.toMatchObject({ code: 'exited' });

    // The session that had exited: its exit line and code kept.
    expect(sessions[2]).toMatchObject({ state: 'exited', exitCode: 5 });
    const doneText = await read(second, done.id);
    expect(doneText).toContain('[Session exited (code 5)]');
    expect(doneText.endsWith(RESTARTED_EXITED_LINE)).toBe(true);

    // Owner and lock kept; the locked session runs a new shell too.
    expect(sessions[3]).toMatchObject({ owner: shell.id, userInput: 'locked', state: 'running' });
    await waitForText(second, locked.id, separator);

    // The restored state was saved at once: the exec session is exited on disk.
    expect(savedState(dataDir).sessions.find((s) => s.id === exec.id)).toMatchObject({ state: 'exited' });
  });

  it('shows one separator and exit line in a session restored as exited, however often the app restarts', async () => {
    const dataDir = newDataDir();
    const first = await start(dataDir);
    const done = await call<Session>(first, 'session.create', { workspace: 'default', exec: "sh -c 'echo bye; exit 5'" });
    await waitForExit(first, done.id);
    await stop(first);
    const second = await start(dataDir);
    const afterOne = await read(second, done.id);
    expect(afterOne.endsWith(RESTARTED_EXITED_LINE)).toBe(true);
    await stop(second);
    const third = await start(dataDir);
    const afterTwo = await read(third, done.id);
    expect(afterTwo).toBe(afterOne);
    expect(afterTwo.split(RESTARTED_EXITED_LINE)).toHaveLength(2);
    expect(afterTwo.split('── restarted ·')).toHaveLength(2);
  });

  it("answers a program's terminal queries in a locked session no window shows", async () => {
    const core = await start(newDataDir());
    const [owner] = await call<Session[]>(core, 'session.list');
    const locked = await call<Session>(core, 'session.create', { workspace: 'default', owner: owner!.id });
    expect(locked.userInput).toBe('locked');
    // The terminal's replies arrive as input: `cat -v` prints them (until 1 s without input).
    await run(
      core,
      locked.id,
      "stty -echo -icanon min 0 time 10; printf '\\033[6n\\033[c\\033]11;?\\033\\\\'; cat -v; stty sane; echo; echo replies-$((1+1))",
    );
    const text = await waitForText(core, locked.id, /^replies-2$/m);
    const line = text.split('\n').find((l) => l.startsWith('^['));
    expect(line).toMatch(/^\^\[\[\d+;1R\^\[\[\?1;2c\^\[\]11;rgb:1e1e\/1e1e\/1e1e\^\[\\$/);
  });

  it('sends session.created before the cwd the session host reports for a missing folder while starting it', async () => {
    const core = await start(newDataDir());
    const events: Array<{ event: string; cwd: string; state: string }> = [];
    core.model.subscribe((m) => {
      if (m.event.startsWith('session.')) {
        const s = m.data as Session;
        events.push({ event: m.event, cwd: s.cwd, state: s.state });
      }
    });
    const missing = join(root, 'no-such-dir');
    const s = await call<Session>(core, 'session.create', { workspace: 'default', cwd: missing });
    expect(events).toEqual([
      { event: 'session.created', cwd: missing, state: 'running' },
      { event: 'session.updated', cwd: home, state: 'running' },
    ]);
    expect(core.model.getSession(s.id)!.cwd).toBe(home);
  });

  it('restores a snapshot taken with bracketed paste and the alternate screen on to a working new shell', async () => {
    const dataDir = newDataDir();
    const first = await start(dataDir);
    const [session] = await call<Session[]>(first, 'session.list');
    const id = session!.id;
    // The command line itself must not contain the words checked below: they are printf arguments.
    await run(first, id, `printf 'normal-%s\\n\\033[?2004h\\033[?1049halt-%s\\n' line line`);
    await waitForText(first, id, /^alt-line$/m);
    const hosted = first.host.get(id)!;
    const { data } = await hosted.screen();
    expect(data).toContain('\x1b[?1049h');
    expect(data).toContain('\x1b[?2004h');
    await stop(first);

    const snapshot = readFileSync(join(dataDir, 'history', `${id}.snap`), 'utf8');
    expect(snapshot).toContain('normal-line');
    expect(snapshot).not.toContain('alt-line');
    expect(snapshot).not.toContain('\x1b[?2004h');
    expect(snapshot).not.toContain('\x1b[?1049h');

    const second = await start(dataDir);
    const text = await waitForText(second, id, '── restarted ·');
    expect(text).toContain('normal-line');
    expect(text).not.toContain('alt-line');
    expect((await second.host.get(id)!.screen()).data).not.toContain('\x1b[?1049h');
    await run(second, id, 'echo $((6*7))');
    await waitForText(second, id, /^42$/m);
  });

  it('writes the separator below the old output when a program left the cursor mid-screen', async () => {
    const dataDir = newDataDir();
    const first = await start(dataDir);
    const [session] = await call<Session[]>(first, 'session.list');
    const id = session!.id;
    // Like a full-screen program (Claude Code) that drew its last rows and moved the cursor up.
    await run(first, id, `printf 'top\\nmid\\nbottom-%s\\nbottom-%s\\033[2A' 1 2; sleep 30`);
    await waitForText(first, id, /^bottom-2$/m);
    const hosted = first.host.get(id)!;
    const { data, cols, rows } = await hosted.screen();
    const screen = new XtermScreen(cols, rows);
    await screen.write(data);
    const buffer = screen.terminal.buffer.normal;
    expect(buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true)).toBe('mid');
    await stop(first);

    const second = await start(dataDir);
    const separator = '── restarted · 2026-12-07 15:30 ──';
    const lines = (await waitForText(second, id, separator)).split('\n');
    const at = lines.indexOf(separator);
    expect(lines.slice(at - 4, at + 1)).toEqual(['top', 'mid', 'bottom-1', 'bottom-2', separator]);
    await run(second, id, 'echo $((6*7))');
    await waitForText(second, id, /^42$/m);
  });

  it('keeps a corrupted state file aside and starts like a first launch', async () => {
    const dataDir = newDataDir();
    writeFileSync(join(dataDir, 'state.json'), '{"version": 1, "workspaces": [');
    const core = await start(dataDir);
    expect(core.corruptStateCopy).toBe(join(dataDir, 'state.json.corrupt-20261207-153000'));
    expect(readFileSync(core.corruptStateCopy!, 'utf8')).toBe('{"version": 1, "workspaces": [');
    expect((await call<Workspace[]>(core, 'workspace.list')).map((w) => w.name)).toEqual(['default']);
    expect(savedState(dataDir).workspaces.map((w) => w.name)).toEqual(['default']);
  });

  it('keeps the history of a corrupted state next to its copy', async () => {
    const dataDir = newDataDir();
    mkdirSync(join(dataDir, 'history'));
    writeFileSync(join(dataDir, 'history', 's_old1.snap'), 'old output');
    writeFileSync(join(dataDir, 'state.json'), 'not json');
    const core = await start(dataDir);
    expect(core.corruptStateCopy).toBe(join(dataDir, 'state.json.corrupt-20261207-153000'));
    expect(readFileSync(join(dataDir, 'history.corrupt-20261207-153000', 's_old1.snap'), 'utf8')).toBe('old output');
  });

  it('kills the sessions at shutdown even when saving the state fails, and reports the failure', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir);
    const [session] = await call<Session[]>(core, 'session.list');
    await core.host.get(session!.id)!.whenSpawned();
    const pid = processes.note(core.host.get(session!.id)!.pid);
    mkdirSync(join(dataDir, `state.json.${process.pid}.tmp`)); // a folder where the temp file must go: the write fails
    await expect(core.shutdown()).rejects.toThrow();
    started.splice(started.indexOf(core), 1);
    expect(core.host.ids()).toEqual([]);
    await processes.untilEnded([pid], 5000);
  });

  it('saves snapshots periodically for sessions with new output, keeps them for a reopen on close, deletes them on a workspace close; saves structural changes debounced', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir, { snapshotIntervalMs: 100, saveDebounceMs: 50 });
    const session = await call<Session>(core, 'session.create', { workspace: 'default', name: 'periodic' });
    await vi.waitFor(() => expect(savedState(dataDir).sessions.map((s) => s.name)).toContain('periodic'), { timeout: 5000 });
    const file = join(dataDir, 'history', `${session.id}.snap`);
    await run(core, session.id, 'echo periodic-$((3*3))');
    await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toContain('periodic-9'), { timeout: 5000, interval: 50 });

    await call(core, 'session.rename', { session: session.id, name: 'renamed' });
    await vi.waitFor(() => expect(savedState(dataDir).sessions.map((s) => s.name)).toContain('renamed'), { timeout: 5000 });
    await call(core, 'session.close', { session: session.id });
    await vi.waitFor(() => expect(savedState(dataDir).retiredIds).toContain(session.id), { timeout: 5000 });
    // Listed for a reopen: the history at the close is kept.
    await core.saveSnapshots();
    expect(readFileSync(file, 'utf8')).toContain('periodic-9');

    // A workspace close lists nothing: its sessions' snapshots go, and so do its listed closes'.
    const ws = await call<Workspace>(core, 'workspace.create', { name: 'gone', cwd: root });
    const inside = await call<Session>(core, 'session.create', { workspace: ws.id });
    const listed = await call<Session>(core, 'session.create', { workspace: ws.id });
    await run(core, inside.id, 'echo inside-$((2*2))');
    await vi.waitFor(() => expect(existsSync(join(dataDir, 'history', `${inside.id}.snap`))).toBe(true), { timeout: 5000, interval: 50 });
    await call(core, 'session.close', { session: listed.id });
    await core.saveSnapshots();
    expect(existsSync(join(dataDir, 'history', `${listed.id}.snap`))).toBe(true);
    await call(core, 'workspace.close', { workspace: ws.id });
    await core.saveSnapshots();
    expect(existsSync(join(dataDir, 'history', `${inside.id}.snap`))).toBe(false);
    expect(existsSync(join(dataDir, 'history', `${listed.id}.snap`))).toBe(false);
  });

  it('saves a title change only with the next other change (here the exit)', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir, { saveDebounceMs: 0 });
    const [session] = await call<Session[]>(core, 'session.list');
    // A save scheduled by the title change (debounce 0) would run before this longer timer, set
    // when the title arrives.
    const afterTitle = new Promise<void>((resolve) => {
      const off = core.model.subscribe((message) => {
        if (message.event === 'session.updated' && message.data.title === 'busy') {
          off();
          setTimeout(resolve, 20);
        }
      });
    });
    await run(core, session!.id, "printf '\\033]0;busy\\007'");
    await afterTitle;
    expect(savedState(dataDir).sessions[0]!.title).toBe('');
    await run(core, session!.id, 'exit');
    await vi.waitFor(() => expect(savedState(dataDir).sessions[0]).toMatchObject({ state: 'exited', title: 'busy' }), { timeout: 5000 });
  });

  it('schedules no save for a bar change', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir, { saveDebounceMs: 0 });
    const [session] = await call<Session[]>(core, 'session.list');
    await run(core, session!.id, 'echo ready-$((2*4))');
    await waitForText(core, session!.id, /^ready-8$/m);
    // The Model's events reach the core synchronously, so a save scheduled by a bar change would be
    // seen once `session.setBar` returns.
    const scheduleSave = vi.spyOn(core.persistence, 'scheduleSave');
    await call(core, 'session.setBar', { session: session!.id, items: [{ type: 'text', text: 'Max 5x' }] });
    await call(core, 'session.setBar', { session: session!.id, items: [] });
    expect(scheduleSave).not.toHaveBeenCalled();
    // A structural change does save.
    await call(core, 'session.rename', { session: session!.id, name: 'renamed' });
    expect(scheduleSave).toHaveBeenCalled();
    await vi.waitFor(() => expect(savedState(dataDir).sessions.map((s) => s.name)).toContain('renamed'), { timeout: 5000 });
  });

  it('saves the current history on demand', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir);
    const [session] = await call<Session[]>(core, 'session.list');
    await run(core, session!.id, 'echo demand-$((5*5))');
    await waitForText(core, session!.id, /^demand-25$/m);
    await core.saveSnapshots();
    expect(readFileSync(join(dataDir, 'history', `${session!.id}.snap`), 'utf8')).toContain('demand-25');
  });
});

describe.runIf(posix)('a host that does not answer', () => {
  it('holds up neither the saved state and histories nor, for long, the shutdown', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dataDir = newDataDir();
    const backend = hostBackend(dataDir);
    const core = await start(dataDir, { backend, saveDebounceMs: 60_000 });
    const [silent] = await call<Session[]>(core, 'session.list');
    const other = await call<Session>(core, 'session.create', { workspace: 'default', name: 'other' });
    for (const { id } of [silent!, other]) {
      await run(core, id, 'echo last-$((6*7))');
      await waitForText(core, id, /^last-42$/m);
    }
    const pids = [silent!, other].flatMap(({ id }) => {
      const { pid, programPid } = backend.connections.get(id)!.facts;
      return [processes.note(pid, { commandLine: id }), processes.note(programPid, { parent: pid })];
    });
    processes.signal(pids[0]!, 'SIGSTOP');
    // A name is saved with a delay.
    await call(core, 'session.rename', { session: other.id, name: 'renamed' });
    const begin = Date.now();
    const done = stop(core);
    expect(savedState(dataDir).sessions.map((s) => s.name)).toContain('renamed');
    const file = join(dataDir, 'history', `${other.id}.snap`);
    await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toContain('last-42'), { timeout: 900 });
    await done;
    // Not the 15 seconds that an answer may take, nor the 10 for the end of a host.
    expect(Date.now() - begin).toBeLessThan(8_000);
    await processes.untilEnded(pids);
    expect(readdirSync(join(dataDir, 'hosts'))).toEqual([]);
    error.mockRestore();
  });
});

describe.runIf(posix)('run-core (bundled)', () => {
  it('starts the core in the given data folder, prints a ready line, and on SIGTERM saves and leaves the programs', async () => {
    const dataDir = newDataDir();
    // The core captures the login environment at startup: a temp HOME and bash keep it away from
    // the developer's own shell and rc files.
    const env: Record<string, string> = { ...sanitizedEnv(), HOME: home, SHELL: '/bin/bash', MINDAL_DATA_DIR: dataDir, MINDAL_TEST_SHELL: SHELL };
    delete env.ZDOTDIR;
    delete env.BASH_ENV;
    delete env.ENV;
    const child = spawn(process.execPath, [join(repoRoot, 'out', 'core', 'run-core.js')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    try {
      const line = await new Promise<string>((resolve, reject) => {
        createInterface({ input: child.stdout }).once('line', resolve);
        void exited.then((code) => reject(new Error(`run-core exited with ${code}: ${stderr}`)));
      });
      const ready = JSON.parse(line);
      expect(ready).toMatchObject({ ready: true, pid: child.pid, dataDir, socket: join(dataDir, 'mindal.sock'), corruptStateCopy: null });
      const [session] = savedState(dataDir).sessions;
      expect(session).toMatchObject({ name: 'shell', state: 'running' });
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
      expect(existsSync(join(dataDir, 'history', `${session!.id}.snap`))).toBe(true);
      expect(await hostedSessions(dataDir)).toEqual([session!.id]);
    } finally {
      child.kill('SIGKILL');
      await endHosts(dataDir);
    }
  });

  it('refuses to start without a data folder', async () => {
    const env = sanitizedEnv();
    const child = spawn(process.execPath, [join(repoRoot, 'out', 'core', 'run-core.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    expect(code).toBe(2);
    expect(stderr).toMatch(/data folder is required/);
  });
});
