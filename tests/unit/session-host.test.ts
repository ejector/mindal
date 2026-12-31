// SessionHost over a fake backend: the bookkeeping around the process of a session (output, OSC,
// exit, kill, environment). The same behaviour against `mindal-host` is in tests/integration.
import { homedir, tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MindalError } from '../../src/core/protocol';
import { MAX_RECONNECTS, parseOsc7, SessionHost, type HostedSession, type SessionHostEvents, type SessionHostOptions, type SessionSpec, type ShellStart } from '../../src/core/session-host';
import type { ShellSpec } from '../../src/core/shell';
import type { Env } from '../../src/core/shell-env';
import { FakeBackend, type FakeProcess } from '../fake-backend';

/** A `shellFor` that starts every shell session with this shell, without a notice. */
const fixedShell = (shell: ShellSpec) => (): ShellStart => ({ shell, notice: null });

function makeHost(
  options: {
    loginEnv?: Env | Promise<Env>;
    events?: SessionHostEvents;
    killGraceMs?: number;
    platform?: NodeJS.Platform;
    extra?: Partial<SessionHostOptions>;
  } = {},
) {
  const backend = new FakeBackend();
  const events = {
    onCwd: vi.fn(),
    onTitle: vi.fn(),
    onExit: vi.fn(),
    onCommandStart: vi.fn(),
    onCommandEnd: vi.fn(),
    ...options.events,
  };
  const host = new SessionHost({
    backend,
    shellFor: fixedShell({ file: '/bin/bash', args: ['--noprofile', '--norc'] }),
    shellEnv: { PATH: '/usr/bin:/bin', HOME: '/home/u', CLAUDECODE: '1', MINDAL_SOCKET: '/parent.sock' },
    loginEnv: options.loginEnv ?? { PATH: '/login/bin:/usr/bin', LOGIN: 'yes', CLAUDE_CODE_SSE_PORT: '1' },
    socket: '/data/mindal.sock',
    binDir: '/data/bin',
    home: homedir(),
    killGraceMs: options.killGraceMs ?? 50,
    ...(options.platform ? { platform: options.platform } : {}),
    ...options.extra,
    events,
  });
  return { backend, host, events };
}

const shellSpec = (id = 's_aaaa', cwd = tmpdir()): SessionSpec => ({ id, workspace: 'ws_bbbb', cwd, mode: 'shell', exec: null, shell: null });

describe('SessionHost (fake backend)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('starts the shell with the session environment and default size', async () => {
    const { backend, host } = makeHost({ platform: 'linux' });
    const s = host.start(shellSpec());
    const p = backend.last();
    expect(p.start.program).toBe('/bin/bash');
    expect(p.start.args).toEqual(['--noprofile', '--norc']);
    expect(p.start.cwd).toBe(tmpdir());
    expect([p.start.cols, p.start.rows]).toEqual([120, 30]);
    expect(p.start).toMatchObject({ id: 's_aaaa', nonce: s.nonce });
    expect(p.start.env!).toMatchObject({
      MINDAL_SESSION_ID: 's_aaaa',
      MINDAL_WORKSPACE_ID: 'ws_bbbb',
      MINDAL_SOCKET: '/data/mindal.sock',
      MINDAL_BIN: '/data/bin',
      PATH: '/data/bin:/usr/bin:/bin',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    });
    expect(p.start.env!.CLAUDECODE).toBeUndefined();
    expect([s.state, s.pid]).toEqual(['starting', null]);
    await s.whenSpawned();
    expect([s.state, s.pid]).toEqual(['running', p.programPid]);
    expect(() => host.start(shellSpec())).toThrow(/already started/);
  });

  it('gives every program a run id of its own, in its environment and to its process', () => {
    const { backend, host } = makeHost({ platform: 'linux' });
    const ids = ['s_aaaa', 's_bbbb'].map((id) => {
      const { runId } = host.start(shellSpec(id));
      expect([backend.last().start.env!.MINDAL_RUN_ID, backend.last().start.runId]).toEqual([runId, runId]);
      return runId;
    });
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('rootPids gives the PID of the program of running sessions only', async () => {
    const { backend, host } = makeHost({ platform: 'linux' });
    const a = host.start(shellSpec('s_aaaa'));
    const first = backend.last();
    expect(host.rootPids()).toEqual(new Map()); // not started yet
    const c = host.start(shellSpec('s_cccc'));
    await Promise.all([a.whenSpawned(), c.whenSpawned()]);
    expect(host.rootPids()).toEqual(new Map([['s_aaaa', first.programPid], ['s_cccc', backend.last().programPid]]));
    await first.exit(0);
    expect([...host.rootPids().keys()]).toEqual(['s_cccc']);
  });

  it('shows output and gives it to listeners; reports OSC 0/2 title and OSC 7 cwd', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const chunks: string[] = [];
    s.onOutput((d) => chunks.push(d));
    backend.last().output('hello\r\n\x1b]0;first\x07\x1b]2;second\x07\x1b]7;file://host/c/tmp/a%20b\x07world\r\n');
    await s.readText();
    expect(chunks.join('')).toContain('hello');
    expect(await s.readText()).toBe(['hello', 'world'].join('\n'));
    expect(events.onTitle).toHaveBeenNthCalledWith(1, 's_aaaa', 'first');
    expect(events.onTitle).toHaveBeenNthCalledWith(2, 's_aaaa', 'second');
    // On Windows a Git Bash path becomes a Windows one.
    expect(events.onCwd).toHaveBeenCalledWith('s_aaaa', process.platform === 'win32' ? 'C:/tmp/a b' : '/c/tmp/a b');
    expect((await s.screen()).data).toContain('hello');
  });

  it('reports the start (OSC 133 C) and the end of a command line: OSC 133 D or A after a C, once', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await s.readText();
    expect(events.onCommandEnd).not.toHaveBeenCalled();
    expect(events.onCommandStart).not.toHaveBeenCalled();
    p.output('\x1b]133;C\x07out\r\n\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await s.readText();
    expect(events.onCommandStart).toHaveBeenCalledWith('s_aaaa', null);
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    expect(events.onCommandEnd).toHaveBeenCalledWith('s_aaaa', 0);
    p.output('\x1b]133;C\x07\x1b]133;A\x07$ ');
    await s.readText();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(2);
    p.output('\x1b]133;C\x07');
    await s.readText();
    p.ignoresSignals = true;
    host.close('s_aaaa');
    await p.output('\x1b]133;C\x07\x1b]133;D;0\x07');
    expect(events.onCommandEnd).toHaveBeenCalledTimes(2);
    expect(events.onCommandStart).toHaveBeenCalledTimes(3);
  });

  it("reports the command line of an OSC 633 E with the session's nonce with the C after it, unescaped; a C without one has none", async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    const nonce = s.nonce;
    expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
    expect(host.start(shellSpec('s_bbbb')).nonce).not.toBe(nonce);
    p.output('\x1b]133;A\x07$ \x1b]133;B\x07');
    p.output(`\x1b]633;E;claude --model opus "a\\x3b b\\\\c";${nonce}\x07\x1b]133;C\x07`);
    await s.readText();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', 'claude --model opus "a; b\\c"');
    p.output('\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;C\x07');
    await s.readText();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', null);
    // An E whose C never came is forgotten at the next prompt.
    p.output(`\x1b]133;D;0\x07\x1b]633;E;stale;${nonce}\x07\x1b]133;A\x07$ \x1b]133;C\x07`);
    await s.readText();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', null);
    // Other OSC 633 messages change nothing.
    p.output(`\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]633;E;ls -l;${nonce}\x07\x1b]633;P;Cwd=/x\x07\x1b]133;C\x07`);
    await s.readText();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', 'ls -l');
    // An E without the nonce, or with another one, was printed by a program: the C has no line.
    for (const e of ['E;claude evil', 'E;claude evil;guess', `E;claude evil;${nonce}x`]) {
      p.output(`\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]633;${e}\x07\x1b]133;C\x07`);
      await s.readText();
      expect(events.onCommandStart, e).toHaveBeenLastCalledWith('s_aaaa', null);
    }
  });

  it('a C while a command line runs starts nothing (a program printed it); D reports its exit code', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output(`\x1b]133;A\x07$ \x1b]633;E;claude;${s.nonce}\x07\x1b]133;C\x07`);
    await s.readText();
    expect(events.onCommandStart).toHaveBeenCalledTimes(1);
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', 'claude');
    // Even with the right nonce (a program cannot know it): ignored while the line runs.
    p.output(`\x1b]633;E;claude evil;${s.nonce}\x07\x1b]133;C\x07\x1b]133;C\x07`);
    await s.readText();
    expect(events.onCommandStart).toHaveBeenCalledTimes(1);
    expect(events.onCommandEnd).not.toHaveBeenCalled();
    p.output('\x1b]133;D;143\x07\x1b]133;A\x07$ ');
    await s.readText();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    expect(events.onCommandEnd).toHaveBeenLastCalledWith('s_aaaa', 143);
    // The E seen while the line ran is not the next line's.
    p.output('\x1b]133;C\x07');
    await s.readText();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', null);
    // An A after a C, or a D without a code, ends it with no exit code.
    p.output('\x1b]133;A\x07$ \x1b]133;C\x07\x1b]133;D\x07');
    await s.readText();
    expect(events.onCommandEnd).toHaveBeenNthCalledWith(2, 's_aaaa', null);
    expect(events.onCommandEnd).toHaveBeenNthCalledWith(3, 's_aaaa', null);
  });

  it("a foreign C before the shell's own E and C (the user's shell integration) still gets the line", async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    // iTerm2's or Powerlevel10k's preexec hook sends its C before Mindal's E and C.
    p.output(`\x1b]133;A\x07$ \x1b]133;C;foreign\x07\x1b]633;E;claude --model opus;${s.nonce}\x07\x1b]133;C\x07`);
    await s.readText();
    expect(events.onCommandStart).toHaveBeenCalledTimes(2);
    expect(events.onCommandStart).toHaveBeenNthCalledWith(1, 's_aaaa', null);
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', 'claude --model opus');
    // Once the command has its line, nothing replaces it: not even an E with the nonce.
    p.output(`\x1b]633;E;claude evil;${s.nonce}\x07\x1b]133;C\x07\x1b]133;C\x07`);
    await s.readText();
    expect(events.onCommandStart).toHaveBeenCalledTimes(2);
    expect(events.onCommandEnd).not.toHaveBeenCalled();
    p.output(`\x1b]133;D;0;${s.nonce}\x07\x1b]133;A\x07$ `);
    await s.readText();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    // A C without a line while a command without one runs still changes nothing.
    p.output('\x1b]133;C\x07\x1b]133;C\x07');
    await s.readText();
    expect(events.onCommandStart).toHaveBeenCalledTimes(3);
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', null);
  });

  it('reports the shell\'s own end (onLineEnd) only for a D with the nonce, also after a program\'s mark', async () => {
    const onLineEnd = vi.fn();
    const { backend, host, events } = makeHost({ events: { onLineEnd } });
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output(`\x1b]133;A\x07$ \x1b]633;E;claude;${s.nonce}\x07\x1b]133;C\x07`);
    // A program prints a D, then one with another nonce: the command ends, the line does not.
    p.output('\x1b]133;D;0\x07\x1b]133;D;1;guess\x07');
    await s.readText();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    expect(onLineEnd).not.toHaveBeenCalled();
    // The shell's D comes later: the line ends, with its code.
    p.output(`\x1b]133;D;130;${s.nonce}\x07\x1b]133;A\x07$ `);
    await s.readText();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    expect(onLineEnd).toHaveBeenCalledTimes(1);
    expect(onLineEnd).toHaveBeenLastCalledWith('s_aaaa', 130);
    // The usual order: the shell's D ends both, the command first.
    p.output(`\x1b]633;E;ls;${s.nonce}\x07\x1b]133;C\x07\x1b]133;D;0;${s.nonce}\x07`);
    await s.readText();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(2);
    expect(events.onCommandEnd).toHaveBeenLastCalledWith('s_aaaa', 0);
    expect(onLineEnd).toHaveBeenLastCalledWith('s_aaaa', 0);
  });

  it('readText joins wrapped rows, trims trailing blanks and returns the last N lines', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    // It has its process with the size it was asked with: the new one follows.
    s.resize(10, 5);
    await s.readText();
    expect(backend.last().sizes).toEqual([[10, 5]]);
    backend.last().output('one\r\n0123456789abcdef\r\nthree   \r\n\r\n');
    expect(await s.readText()).toBe(['one', '0123456789abcdef', 'three'].join('\n'));
    expect(await s.readText(2)).toBe(['0123456789abcdef', 'three'].join('\n'));
    expect(await s.readText(0)).toBe('');
  });

  it('readText leaves out the empty cell before a wide character that wrapped', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    s.resize(10, 20);
    const lines = ['✅', '❤️', '🇺🇦', '👩🏽‍💻', '語'].map((wide) => `${'x'.repeat(9)}${wide}yz`);
    // A space that was printed there stays, and so does one before a narrow character.
    lines.push(`${'x'.repeat(9)} ✅yz`, `${'x'.repeat(9)} yz`);
    backend.last().output(lines.map((line) => `${line}\r\n`).join(''));
    expect(await s.readText()).toBe(lines.join('\n'));
    expect(await s.readText(2)).toBe(lines.slice(-2).join('\n'));
  });

  it('passes user input to the program, also what was typed while it started, until it has exited', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    s.input('typed ahead\r');
    await s.whenSpawned();
    s.input('ls\r');
    await s.readText();
    expect(backend.last().written).toEqual(['typed ahead\r', 'ls\r']);
    await backend.last().exit(0);
    s.input('more');
    await s.readText();
    expect(backend.last().written).toEqual(['typed ahead\r', 'ls\r']);
  });

  it('writes the exit line and reports the exit code (signals as 128 + n)', async () => {
    const { backend, host, events } = makeHost();
    const a = host.start(shellSpec('s_a001'));
    const chunks: string[] = [];
    a.onOutput((d) => chunks.push(d));
    await backend.last().exit(3);
    await a.readText();
    expect(a.state).toBe('exited');
    expect(a.exitCode).toBe(3);
    expect(chunks.join('')).toContain('[Session exited (code 3)]');
    expect(await a.readText()).toContain('[Session exited (code 3)]');
    expect(events.onExit).toHaveBeenCalledWith('s_a001', 3);

    const b = host.start(shellSpec('s_a002'));
    await backend.last().exit(0, 9);
    expect(b.exitCode).toBe(137);
    expect(events.onExit).toHaveBeenCalledWith('s_a002', 137);
  });

  it('starts in the home folder with a notice when the cwd is missing', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec('s_aaaa', '/no/such/folder'));
    await s.readText();
    expect(backend.last().start.cwd).toBe(homedir());
    expect((await s.readText()).split('\n')[0]).toBe(`Folder /no/such/folder no longer exists; started in ${homedir()}.`);
    expect(events.onCwd).toHaveBeenCalledWith('s_aaaa', homedir());
  });

  it('runs exec sessions with the captured login env once it is available', async () => {
    let resolveEnv!: (env: Env) => void;
    const { backend, host } = makeHost({ loginEnv: new Promise<Env>((r) => (resolveEnv = r)), platform: 'linux' });
    const s = host.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: `sh -c 'exit 3'` });
    expect(s.state).toBe('starting');
    expect(backend.started).toHaveLength(0);
    resolveEnv({ PATH: '/login/bin', LOGIN: 'yes', CLAUDECODE: '1' });
    await vi.waitFor(() => expect(backend.started).toHaveLength(1));
    const p = backend.last();
    expect(p.start.program).toBe('/bin/sh');
    expect(p.start.env!).toMatchObject({ LOGIN: 'yes', PATH: '/data/bin:/login/bin', MINDAL_SESSION_ID: 's_eeee' });
    expect(p.start.env!.CLAUDECODE).toBeUndefined();
    await s.whenSpawned();
    expect(s.state).toBe('running');
  });

  it('a session closed before its exec process spawned never starts and still counts as exited', async () => {
    let resolveEnv!: (env: Env) => void;
    const { backend, host, events } = makeHost({ loginEnv: new Promise<Env>((r) => (resolveEnv = r)) });
    const s = host.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: 'sleep 10' });
    host.close('s_eeee');
    resolveEnv({});
    await s.whenExited();
    expect(s.state).toBe('exited');
    expect(backend.started).toHaveLength(0);
    expect(host.get('s_eeee')).toBeUndefined();
    expect(events.onExit).not.toHaveBeenCalled();
  });

  it('dispose does not wait for the grace period when an exec session is still waiting for the login env', async () => {
    const { host } = makeHost({ loginEnv: Promise.resolve({}), killGraceMs: 10_000 });
    const s = host.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: 'sleep 10' });
    expect(s.state).toBe('starting');
    const started = Date.now();
    await host.dispose();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(s.state).toBe('exited');
  });

  it('maps cmd.exe exit 9009 to 127 with a notice on Windows', async () => {
    const { backend, host, events } = makeHost({ platform: 'win32', loginEnv: { Path: 'C:\\Windows', ComSpec: 'C:\\Windows\\cmd.exe' } });
    const s = host.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: 'nosuchprog --flag' });
    await vi.waitFor(() => expect(backend.started).toHaveLength(1));
    expect(backend.last().start.program).toBe('C:\\Windows\\cmd.exe');
    await backend.last().exit(9009);
    expect(s.exitCode).toBe(127);
    expect(events.onExit).toHaveBeenCalledWith('s_eeee', 127);
    const text = (await s.readText()).split('\n');
    const notice = text.indexOf('mindal: command not found: nosuchprog');
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('[Session exited (code 127)]')).toBeGreaterThan(notice);
  });

  it('reports a missing program as 127 on Windows when cmd.exe ended with another code, and no other failure', async () => {
    const { backend, host } = makeHost({ platform: 'win32', loginEnv: { Path: 'C:\\nowhere' } });
    const codeOf = async (exec: string): Promise<number | null> => {
      const s = host.start({ id: `s_${backend.started.length}`, workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec });
      await s.whenSpawned();
      await backend.last().exit(1);
      return s.exitCode;
    };
    expect(await codeOf('nosuchprog --flag')).toBe(127);
    expect(await codeOf('exit 1')).toBe(1);
    expect(await codeOf('cd . && nosuchprog')).toBe(1);
  });

  it('isolates errors thrown by the event callbacks', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const boom = () => {
      throw new Error('boom');
    };
    const { backend, host } = makeHost({ events: { onTitle: boom, onCwd: boom, onExit: boom } });
    const s = host.start(shellSpec('s_aaaa', '/no/such/folder'));
    backend.last().output('\x1b]0;title\x07\x1b]7;file:///c/tmp\x07after\r\n');
    expect(await s.readText()).toContain('after');
    await backend.last().exit(0);
    expect(s.state).toBe('exited');
    expect(error).toHaveBeenCalledTimes(4);
  });

  it('isolates an onExit error after a failed exec spawn (no unhandled rejection)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { backend, host } = makeHost({
      loginEnv: Promise.resolve({}),
      events: {
        onExit: () => {
          throw new Error('boom');
        },
      },
    });
    backend.programError = 'posix_spawn failed';
    const s = host.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: 'sleep 10' });
    await s.whenExited();
    expect(s.exitCode).toBe(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('a closed session no longer reports title or cwd', async () => {
    const { backend, host, events } = makeHost();
    host.start(shellSpec());
    backend.last().ignoresSignals = true;
    host.close('s_aaaa');
    await backend.last().output('\x1b]0;late\x07\x1b]7;file:///tmp\x07');
    expect(events.onTitle).not.toHaveBeenCalled();
    expect(events.onCwd).not.toHaveBeenCalled();
  });

  it('reports a failed spawn as an exit with code 1 and a notice', async () => {
    const { backend, host, events } = makeHost();
    backend.programError = 'posix_spawn failed';
    const s = host.start(shellSpec());
    await s.readText();
    expect(s.state).toBe('exited');
    expect(await s.readText()).toContain('mindal: failed to start /bin/bash: posix_spawn failed');
    expect(events.onExit).toHaveBeenCalledWith('s_aaaa', 1);
  });

  /** A session whose program runs. */
  async function running(host: SessionHost, id = 's_aaaa'): Promise<HostedSession> {
    const s = host.start(shellSpec(id));
    await s.whenSpawned();
    return s;
  }

  it('close sends SIGHUP at once, then SIGKILL after the grace period, ends the process and does not report the exit', async () => {
    const { backend, host, events } = makeHost({ killGraceMs: 30 });
    await running(host);
    const p = backend.last();
    p.ignoresSignals = true;
    host.close('s_aaaa');
    expect(host.get('s_aaaa')).toBeUndefined();
    expect(p.signals).toEqual(['SIGHUP']);
    await vi.waitFor(() => expect(p.signals).toEqual(['SIGHUP', 'SIGKILL']));
    await vi.waitFor(() => expect(p.ended).toBe(true));
    expect(events.onExit).not.toHaveBeenCalled();
  });

  it('close still sends SIGKILL to the tree after the grace period when the process exited after SIGHUP', async () => {
    const { backend, host, events } = makeHost({ killGraceMs: 30 });
    const s = await running(host);
    const p = backend.last();
    vi.useFakeTimers();
    host.close('s_aaaa');
    await s.whenExited();
    expect(s.state).toBe('exited');
    await vi.advanceTimersByTimeAsync(29);
    expect([p.signals, p.ended]).toEqual([['SIGHUP'], false]);
    await vi.advanceTimersByTimeAsync(1);
    // Jobs that ignored SIGHUP may outlive the shell; the backend skips groups that are gone.
    expect([p.signals, p.ended]).toEqual([['SIGHUP', 'SIGKILL'], true]);
    expect(events.onExit).not.toHaveBeenCalled();
  });

  it('close with history resolves the history before the kill, without the exit line or later output', async () => {
    const { backend, host } = makeHost({ killGraceMs: 300 });
    const s = await running(host);
    const p = backend.last();
    p.output('\x1b[?1049hfull screen\x1b[?1049l$ echo before\r\nbefore\r\n$ ');
    const history = host.close('s_aaaa', { history: true });
    // Not before the history is there: a SIGHUP handler may print something or clear the screen.
    expect(p.signals).toEqual([]);
    await vi.waitFor(() => expect(p.signals).toEqual(['SIGHUP']));
    const text = await history;
    expect(text).toContain('before');
    expect(text).not.toContain('Session exited');
    // Modes and the alternate screen stay out, as in a history snapshot.
    expect(text).not.toContain('full screen');
    expect(text).not.toContain('\x1b[?1049h');
    expect(s.state).toBe('exited');
    // Without the option, nothing is taken.
    host.start(shellSpec('s_bbbb'));
    expect(await host.close('s_bbbb')).toBeNull();
    expect(await host.close('s_unknown', { history: true })).toBeNull();
  });

  it('a close still ends the program when the connection is lost while it waits for the history', async () => {
    const { backend, host, events } = makeHost({ killGraceMs: 10 });
    const s = await running(host);
    const p = backend.last();
    p.isSilent = true;
    const history = host.close('s_aaaa', { history: true });
    await p.loseConnection();
    await expect(history).rejects.toMatchObject({ code: 'exited' });
    await s.whenEnded();
    expect([p.signals, p.ended, s.state]).toEqual([['SIGHUP', 'SIGKILL'], true, 'exited']);
    // A shutdown meanwhile waits for it too.
    await running(host, 's_bbbb');
    const q = backend.last();
    q.isSilent = true;
    host.close('s_bbbb', { history: true }).catch(() => {});
    void q.loseConnection();
    await host.dispose();
    expect([q.signals, q.ended]).toEqual([['SIGHUP', 'SIGKILL'], true]);
    expect(events.onExit).not.toHaveBeenCalled();
  });

  it('a session closed while its process starts has the text it showed as history, and its process is ended', async () => {
    const { backend, host } = makeHost({ killGraceMs: 10 });
    host.start(shellSpec(), { prelude: 'old output\r\n' });
    expect(await host.close('s_aaaa', { history: true })).toContain('old output');
    await vi.waitFor(() => expect(backend.last().ended).toBe(true));
    expect(backend.last().signals).toEqual(['SIGHUP', 'SIGKILL']);
  });

  it('a session started again under the ID of one that was just closed waits until that one is gone, but not for its grace period', async () => {
    const { backend, host } = makeHost({ killGraceMs: 10_000 });
    await running(host);
    const p = backend.last();
    host.close('s_aaaa');
    const again = host.start(shellSpec(), { prelude: 'old output\r\n' });
    expect(again.plainScreen()).toMatchObject({ data: 'old output\r\n' });
    expect(backend.started).toHaveLength(1);
    await again.whenSpawned();
    expect([p.signals, p.ended]).toEqual([['SIGHUP', 'SIGKILL'], true]);
    expect(backend.started).toHaveLength(2);
    expect(await again.readText()).toBe('old output');
    // Closed while it waits: it never starts.
    host.close('s_aaaa');
    const third = host.start(shellSpec());
    host.close('s_aaaa');
    await third.whenExited();
    await host.dispose();
    expect(backend.started).toHaveLength(2);
  });

  it('dispose kills all sessions, sends SIGKILL to their trees once they are gone and resolves when their processes are', async () => {
    const { backend, host } = makeHost({ killGraceMs: 10_000 });
    await running(host, 's_a001');
    await running(host, 's_a002');
    host.start(shellSpec('s_a003')); // its process is still starting
    const done = host.dispose();
    for (const p of backend.started.slice(0, 2)) expect(p.signals).toEqual(['SIGHUP']);
    await done;
    // The app exits next: jobs left behind get SIGKILL now, not after the 10 s grace period.
    expect(backend.started).toHaveLength(3);
    for (const p of backend.started) expect([p.signals, p.ended]).toEqual([['SIGHUP', 'SIGKILL'], true]);
    expect(host.ids()).toEqual([]);
  });

  it('dispose also sends the pending SIGKILL of a session closed just before', async () => {
    const { backend, host } = makeHost({ killGraceMs: 10_000 });
    await running(host, 's_a001');
    const p = backend.last();
    host.close('s_a001');
    expect(p.signals).toEqual(['SIGHUP']);
    await host.dispose();
    expect([p.signals, p.ended]).toEqual([['SIGHUP', 'SIGKILL'], true]);
  });

  it('a kill that fails is logged and does not stop dispose from killing the other sessions', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { backend, host } = makeHost({ killGraceMs: 20 });
    await running(host, 's_a001');
    await running(host, 's_a002');
    const [first, second] = backend.started as [FakeProcess, FakeProcess];
    first.signalError = new Error('no ps');
    await host.dispose();
    expect([first.signals, first.ended]).toEqual([['SIGHUP', 'SIGKILL'], true]);
    expect([second.signals, second.ended]).toEqual([['SIGHUP', 'SIGKILL'], true]);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('shows the text and the reason, and answers reads from it, when a session gets no process', async () => {
    const { backend, host, events } = makeHost();
    backend.startError = new Error('mindal-host is missing');
    const s = host.start(shellSpec(), { prelude: '\x1b[1mold\x1b[0m\x1b[3Coutput\r\n' });
    const chunks: string[] = [];
    s.onOutput((d) => chunks.push(d));
    const written = s.write('ls').then(null, (e: MindalError) => e.code);
    await s.whenExited();
    const lines = ['mindal: failed to start /bin/bash: mindal-host is missing', '', '[Session exited (code 1)]'];
    expect(await s.readText()).toBe(['old   output', ...lines].join('\n'));
    expect(await s.readText(1)).toBe(lines[2]);
    expect(s.plainScreen()!.data).toBe(`\x1b[1mold\x1b[0m\x1b[3Coutput\r\n${lines.join('\r\n')}\r\n`);
    expect(await s.screen()).toEqual(s.plainScreen());
    expect(chunks.join('')).toBe(`${lines.join('\r\n')}\r\n`);
    expect(await written).toBe('exited');
    // The history that is saved already stays.
    expect(await s.history()).toBeNull();
    expect([s.exitCode, s.pid]).toEqual([1, null]);
    expect(events.onExit).toHaveBeenCalledWith('s_aaaa', 1);
    // Neither a restored session: it shows its history and why it is only that.
    const r = host.restoreExited(shellSpec('s_bbbb'), 'old\r\n', 3);
    expect(await r.readText()).toBe('old\nmindal: mindal-host is missing');
    expect(r.exitCode).toBe(3);
    await host.dispose();
  });

  it('reports output only while somebody needs it, and says once that something is not saved', async () => {
    const onUnsaved = vi.fn();
    const { backend, host } = makeHost({ events: { onUnsaved } });
    const s = await running(host);
    const p = backend.last();
    p.output('\x1b]133;A\x07$ ');
    expect(p.watched).toBe(true); // it is not ready yet
    await vi.waitFor(() => expect(s.ready).toBe(true));
    await s.readText();
    expect(p.watched).toBe(false);
    const stop = s.onOutput(() => {});
    await s.readText();
    expect(p.watched).toBe(true);
    stop();
    await s.readText();
    expect(p.watched).toBe(false);
    await p.output('more');
    expect(onUnsaved.mock.calls).toEqual([['s_aaaa']]);
    expect(await s.history()).toContain('more');
    await p.output('and more');
    expect(onUnsaved).toHaveBeenCalledTimes(2);
  });

  it('asks for the screen after output was dropped, or tells who shows the output', async () => {
    const { backend, host } = makeHost({ extra: { readyQuietMs: 40 } });
    const s = await running(host);
    const p = backend.last();
    p.output('one');
    await p.dropOutput();
    // Nobody shows it: the session itself asks, or it would never see a prompt.
    await p.output('\x1b]133;A\x07$ ');
    await vi.waitFor(() => expect(s.ready).toBe(true));
    const dropped = vi.fn();
    const chunks: string[] = [];
    s.onOutput((d) => chunks.push(d), dropped);
    await s.readText();
    await p.dropOutput();
    expect(dropped).toHaveBeenCalledTimes(1);
    await p.output('two');
    expect(chunks).toEqual([]);
    expect((await s.screen()).data).toContain('two');
    await p.output('three');
    expect(chunks).toEqual(['three']);
  });

  it('knows what it came to when the process dropped the events too', async () => {
    const onLineEnd = vi.fn();
    const { backend, host, events } = makeHost({ platform: 'linux', events: { onLineEnd } });
    const s = await running(host);
    const p = backend.last();
    await p.run('make', '/w');
    const dropped = vi.fn();
    s.onOutput(() => {}, dropped);
    await p.outputUnreported(`\x1b]133;D;3;${s.nonce}\x07`);
    await p.outputUnreported('\x1b[?2004h\x1b]0;now\x07\x1b]7;file://host/other\x07\x1b]133;A\x07$ ');
    expect(dropped).toHaveBeenCalledTimes(2);
    expect(events.onTitle).toHaveBeenLastCalledWith('s_aaaa', 'now');
    expect(events.onCwd).toHaveBeenLastCalledWith('s_aaaa', '/other');
    expect(vi.mocked(events.onCommandEnd).mock.calls).toEqual([['s_aaaa', 3]]);
    expect(onLineEnd.mock.calls).toEqual([['s_aaaa', 3]]);
    expect(await s.runningProgram()).toBeNull();
    // Bracketed paste is on.
    await s.writeLine('two\nlines');
    expect(p.written[0]).toBe('\x1b[200~two\rlines\x1b[201~');
    await host.dispose();
  });

  it('goes on with the process when only the connection was lost', async () => {
    const { backend, host, events } = makeHost();
    const s = await running(host);
    const p = backend.last();
    const dropped = vi.fn();
    s.onOutput(() => {}, dropped);
    await p.loseConnection();
    s.resize(50, 10);
    s.input('typed meanwhile');
    await p.output('\x1b]0;a title\x07meanwhile');
    await vi.waitFor(() => expect(dropped).toHaveBeenCalled());
    expect(await s.readText()).toBe('meanwhile');
    expect([s.state, p.written, p.sizes]).toEqual(['running', ['typed meanwhile'], [[50, 10]]]);
    expect(events.onTitle).toHaveBeenCalledWith('s_aaaa', 'a title');
    await p.loseConnection();
    await p.exit(4);
    await vi.waitFor(() => expect(s.exitCode).toBe(4));
    expect(await s.readText()).toContain('[Session exited (code 4)]');
    await host.dispose();
    expect(p.ended).toBe(true);
  });

  it('reports of the command lines only what happened while the connection was lost', async () => {
    const onLineEnd = vi.fn();
    const { backend, host, events } = makeHost({ events: { onLineEnd } });
    const s = await running(host);
    const p = backend.last();
    const calls = (): unknown[] => [events.onCommandStart, events.onCommandEnd, onLineEnd].map((event) => vi.mocked(event).mock.calls.map((call) => call[1] as unknown));
    /** The connection is lost while this happens. */
    const away = async (happens: () => unknown): Promise<void> => {
      const connect = backend.connect.bind(backend);
      vi.spyOn(backend, 'connect').mockImplementationOnce(async (id) => {
        expect(p.isConnected).toBe(false);
        await happens();
        return connect(id);
      });
      await p.loseConnection();
      await s.readText();
    };
    await p.run('make', '/w');
    await p.endLine(2);
    await p.run('claude', '/w');
    expect(calls()).toEqual([['make', 'claude'], [2], [2]]);
    // The marks of the running line and of the end before it are known.
    await away(() => {});
    await away(() => p.output('more'));
    expect(calls()).toEqual([['make', 'claude'], [2], [2]]);
    p.foreground = undefined;
    expect(await s.runningProgram()).toBe('');
    // It ends as if nothing had been.
    await p.endLine(0);
    expect(calls()).toEqual([['make', 'claude'], [2, 0], [2, 0]]);
    await away(() => {});
    expect(calls()).toEqual([['make', 'claude'], [2, 0], [2, 0]]);
    expect(await s.runningProgram()).toBeNull();
    // What happens meanwhile is told once.
    await away(() => p.run('vim', '/w'));
    await away(() => p.endLine(1));
    expect(calls()).toEqual([['make', 'claude', 'vim'], [2, 0, 1], [2, 0, 1]]);
    await host.dispose();
  });

  it('shows the saved history and the reason when the process of a session is gone, and ends what is left', async () => {
    const { backend, host, events } = makeHost({ killGraceMs: 10, extra: { savedHistory: async () => 'saved\r\n' } });
    const s = await running(host);
    const p = backend.last();
    const dropped = vi.fn();
    s.onOutput(() => {}, dropped);
    p.output('not saved');
    await p.die();
    await s.whenExited();
    expect(dropped).toHaveBeenCalled();
    expect(await s.readText()).toBe('saved\n\nmindal: the session was lost: its process ended unexpectedly\n\n[Session exited (code 1)]');
    expect(p.signals).toEqual(['SIGHUP', 'SIGKILL']);
    expect(events.onExit).toHaveBeenCalledWith('s_aaaa', 1);
    expect(await s.history()).toBeNull();
    host.close('s_aaaa');
    await host.dispose();
  });

  it('gives a session up that is lost again and again, and leaves its program alone', async () => {
    const onLetAlone = vi.fn();
    const { backend, host, events } = makeHost({ killGraceMs: 10, extra: { savedHistory: async () => 'saved\r\n' }, events: { onLetAlone } });
    const s = await running(host);
    const p = backend.last();
    // Another Mindal takes it, this one takes it back, and so on.
    let other = p.connect(false);
    for (let lost = 1; lost <= MAX_RECONNECTS; lost++) {
      const taken = new Promise<void>((resolve) => other.listen({ onClosed: resolve }));
      await taken;
      other = p.connect(false);
    }
    await s.whenExited();
    expect(await s.readText()).toMatch(/^saved\n\nmindal: .*another Mindal may have taken the session over\. Its program may still be running: .*close the session to end it\.$/);
    expect(onLetAlone).toHaveBeenCalledWith('s_aaaa');
    expect(events.onExit).not.toHaveBeenCalled();
    expect([p.isRunning, p.isConnected, p.signals]).toEqual([true, true, []]);
    // Only the user ends it.
    host.close('s_aaaa');
    await host.dispose();
    expect([p.isRunning, p.signals]).toEqual([false, ['SIGHUP', 'SIGKILL']]);
    expect(p.note).toEqual({ closing: true, closed: true });
  });

  it('leaves a session that was given up alone when Mindal goes', async () => {
    const { backend, host } = makeHost({ killGraceMs: 10 });
    const s = await running(host);
    const p = backend.last();
    vi.spyOn(backend, 'connect').mockRejectedValueOnce(new Error('EMFILE'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Nobody could look: that says nothing about the process.
    await p.loseConnection();
    await s.whenExited();
    expect(await s.readText()).toMatch(/^\nmindal: EMFILE\. Its program may still be running: /);
    await host.dispose();
    expect([p.isRunning, p.signals]).toEqual([true, []]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('types a line only when what has to come before it is done', async () => {
    const { backend, host } = makeHost();
    const s = await running(host);
    const p = backend.last();
    void p.prompt();
    const claim = vi.fn(() => p.written.length === 0);
    expect(await s.writeLine('first', { prompt: true, claim })).toBe(true);
    expect(await s.writeLine('second', { prompt: true, claim })).toBe(false);
    expect([claim.mock.calls.length, p.written.join('')]).toEqual([2, 'first\r']);
    await host.dispose();
  });

  it('ends a process that nobody wants; a session with its ID starts when it is gone', async () => {
    const { backend, host } = makeHost({ killGraceMs: 10_000 });
    for (const id of ['s_aaaa', 's_bbbb', 's_cccc']) {
      const connection = await backend.start({ id, program: '/bin/bash', cols: 80, rows: 24 });
      await connection.leave();
    }
    const [a, b, c] = backend.started as [FakeProcess, FakeProcess, FakeProcess];
    b.exit(0);
    backend.silent.add('s_cccc');
    for (const { id } of [a, b, c]) host.lookUp(id, (found) => host.endLeftover(id, found!, false));
    const s = host.start(shellSpec());
    await s.whenSpawned();
    expect([a.ended, a.signals]).toEqual([true, ['SIGHUP', 'SIGKILL']]);
    await vi.waitFor(() => expect([b.ended, c.ended]).toEqual([true, true]));
    expect(b.signals).toEqual([]);
    expect(backend.started).toHaveLength(4);
    await host.dispose();
  });

  it('leaves running programs to the next Mindal, one that is just being started too, and ends the rest', async () => {
    const { backend, host, events } = makeHost({ killGraceMs: 10 });
    const s = await running(host);
    const over = host.start(shellSpec('s_bbbb'));
    await over.whenSpawned();
    await backend.last().exit(3);
    const waiting = s.write('never typed').catch((error: MindalError) => error.code);
    host.start(shellSpec('s_cccc'));
    await host.leave();
    const [first, second, third] = backend.started as [FakeProcess, FakeProcess, FakeProcess];
    expect([first, third].map((p) => [p.isRunning, p.isConnected, p.signals])).toEqual([[true, false, []], [true, false, []]]);
    expect(second.ended).toBe(true);
    expect(await waiting).toBe('exited');
    expect(events.onExit).toHaveBeenCalledTimes(1);
    expect(host.ids()).toEqual([]);
  });
});

describe('parseOsc7', () => {
  it('decodes file URLs', () => {
    expect(parseOsc7('file://myhost/Users/me/my%20dir', 'darwin')).toBe('/Users/me/my dir');
    expect(parseOsc7('file:///tmp', 'linux')).toBe('/tmp');
    expect(parseOsc7('file:///C:/Users/me', 'win32')).toBe('C:/Users/me');
    expect(parseOsc7('http://x/y', 'linux')).toBeNull();
    expect(parseOsc7('file://host/%E0%A4%A', 'linux')).toBeNull();
  });

  it('maps Git Bash, WSL and Cygwin drive paths on Windows and drops other POSIX paths', () => {
    expect(parseOsc7('file://PC/c/Users/me/my%20dir', 'win32')).toBe('C:/Users/me/my dir');
    expect(parseOsc7('file://PC/d', 'win32')).toBe('D:/');
    expect(parseOsc7('file://box/mnt/c/Users/me', 'win32')).toBe('C:/Users/me');
    expect(parseOsc7('file://box/mnt/e/', 'win32')).toBe('E:/');
    expect(parseOsc7('file://PC/cygdrive/c/Users/me', 'win32')).toBe('C:/Users/me');
    expect(parseOsc7('file://PC/cygdrive/d', 'win32')).toBe('D:/');
    expect(parseOsc7('file://PC/C%3A/Users/me', 'win32')).toBe('C:/Users/me');
    expect(parseOsc7('file://PC//server/share/x', 'win32')).toBe('//server/share/x');
    expect(parseOsc7('file://box/home/u', 'win32')).toBeNull();
    expect(parseOsc7('file://PC/usr/bin', 'win32')).toBeNull();
    expect(parseOsc7('file://box/mnt/wsl', 'win32')).toBeNull();
    expect(parseOsc7('file:///', 'win32')).toBeNull();
    // Elsewhere the same paths are kept as they are.
    expect(parseOsc7('file://host/c/Users/me', 'linux')).toBe('/c/Users/me');
    expect(parseOsc7('file://host/mnt/c', 'linux')).toBe('/mnt/c');
  });
});

describe('SessionHost readiness, write and press (fake backend)', () => {
  const quick = { readyQuietMs: 60, integratedReadyQuietMs: 200, promptSettleMs: 30, execReadyMaxMs: 300 };
  const prompt = '\x1b]133;A\x07$ ';
  // Timing tests run on fake timers: `tick` also runs what waits for an answer.
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const settled = async <T>(p: Promise<T>): Promise<T> => {
    await tick(1);
    return p;
  };
  const execSpec = (exec = 'cat'): SessionSpec => ({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', exec, shell: null });
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (error) {
      return error instanceof MindalError ? error.code : `not a MindalError: ${String(error)}`;
    }
    return 'resolved';
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('without integration a shell is ready after a quiet period following its first output', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: quick });
    const s = host.start(shellSpec());
    await tick(120);
    expect(s.ready).toBe(false); // no output yet
    backend.last().output('starting...');
    await tick(30);
    backend.last().output('more');
    await tick(40);
    expect(s.ready).toBe(false); // the quiet period restarts with each chunk
    await tick(20);
    expect(s.ready).toBe(true);
  });

  it('an OSC 133 A prompt mark makes the session ready once the prompt has settled', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: { readyQuietMs: 10_000, promptSettleMs: 30 } });
    const s = host.start(shellSpec());
    backend.last().output('banner\r\n' + prompt);
    await tick(10);
    expect(s.ready).toBe(false);
    await tick(30);
    expect(s.ready).toBe(true);
  });

  it('the first multi-line write sees bracketed paste turned on in a chunk after the prompt mark', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: { readyQuietMs: 10_000, promptSettleMs: 30 } });
    const s = host.start(shellSpec());
    const p = backend.last();
    const written = s.write('a\nb');
    p.output('\x1b]133;A\x07');
    await tick(10);
    p.output('\x1b]133;B\x07$ \x1b[?2004h'); // zsh turns bracketed paste on after drawing the prompt
    await tick(10);
    expect(p.written).toEqual([]);
    await tick(40);
    await written;
    expect(p.written).toEqual(['\x1b[200~a\rb\x1b[201~']);
  });

  it('an injected shell waits for its prompt mark, with a longer quiet fallback', async () => {
    vi.useFakeTimers();
    const dir = '/data/shell-integration';
    const { backend, host } = makeHost({ extra: { ...quick, shellIntegrationDir: dir, shellFor: fixedShell({ file: '/bin/zsh', args: ['-l'] }) }, platform: 'linux' });
    const s = host.start(shellSpec());
    const p = backend.last();
    expect(p.start.env!.ZDOTDIR).toBe('/data/shell-integration/zsh');
    // The scripts send the session's nonce with each command line.
    expect(p.start.env!.MINDAL_NONCE).toBe(s.nonce);
    p.output('loading rc files');
    await tick(100);
    expect(s.ready).toBe(false); // past readyQuietMs, before integratedReadyQuietMs
    await tick(110);
    expect(s.ready).toBe(true);
  });

  it('a shell the integration does not support keeps the short quiet period', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: { ...quick, shellIntegrationDir: '/data/si', shellFor: fixedShell({ file: '/bin/dash', args: [] }) } });
    const s = host.start(shellSpec());
    expect(backend.last().start.program).toBe('/bin/dash');
    expect(backend.last().start.env!.MINDAL_NONCE).toBeUndefined();
    backend.last().output('$ ');
    await tick(70);
    expect(s.ready).toBe(true);
  });

  it('exec sessions are ready after the quiet period even when they print nothing', async () => {
    vi.useFakeTimers();
    const { host } = makeHost({ loginEnv: {}, extra: quick });
    const s = host.start(execSpec());
    await tick(0);
    expect(s.state).toBe('running');
    expect(s.ready).toBe(false);
    await tick(70);
    expect(s.ready).toBe(true);
  });

  it('an exec program that never stops printing is ready at the latest some time after its first output', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ loginEnv: {}, extra: quick });
    const s = host.start(execSpec('htop'));
    await tick(0);
    const p = backend.last();
    const written = s.write('q');
    for (let i = 0; i < 10; i++) {
      p.output(`frame ${i}\r`); // a spinner: never quiet for readyQuietMs
      await tick(20);
    }
    expect(s.ready).toBe(false);
    expect(p.written).toEqual([]);
    for (let i = 0; i < 6; i++) {
      p.output(`frame ${i}\r`);
      await tick(20);
    }
    expect(s.ready).toBe(true);
    await written;
    expect(p.written).toEqual(['q']);
  });

  it('write waits for readiness, then types the text without Enter', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: quick });
    const s = host.start(shellSpec());
    const p = backend.last();
    const written = s.write('echo hi');
    await tick(20);
    expect(p.written).toEqual([]);
    p.output(prompt);
    await tick(40);
    await written;
    expect(p.written).toEqual(['echo hi']);
    await settled(s.write('second')); // ready: at once
    expect(p.written).toEqual(['echo hi', 'second']);
  });

  it('a press queued after a waiting write is sent after the text', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: quick });
    const s = host.start(shellSpec());
    const p = backend.last();
    const both = Promise.all([s.write('ls'), s.press('enter')]);
    await tick(20);
    expect(p.written).toEqual([]);
    p.output(prompt);
    await tick(40);
    await both;
    expect(p.written).toEqual(['ls', '\r']);
  });

  it('writeLine sends the text and Enter as one task: input queued meanwhile goes after the Enter', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: quick });
    const s = host.start(shellSpec());
    const p = backend.last();
    const typed = s.writeLine('claude');
    const agent = s.write('x');
    await tick(20);
    expect(p.written).toEqual([]);
    p.output(prompt);
    await tick(40);
    expect(await typed).toBe(true);
    await agent;
    expect(p.written).toEqual(['claude', '\r', 'x']);
  });

  it('writeLine types nothing when cancelled during the wait', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: quick });
    const s = host.start(shellSpec());
    const p = backend.last();
    let cancelled = false;
    const typed = s.writeLine('claude', { cancelled: () => cancelled });
    await tick(20);
    cancelled = true;
    p.output(prompt);
    await tick(40);
    expect(await typed).toBe(false);
    expect(p.written).toEqual([]);
  });

  it('press does not wait for readiness', async () => {
    const { backend, host } = makeHost({ extra: { readyQuietMs: 10_000 } });
    const s = host.start(shellSpec());
    await s.press('enter');
    expect(backend.last().written).toEqual(['\r']);
  });

  it('ctrl+c goes ahead of a write still waiting for readiness', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ extra: { readyQuietMs: 10_000, promptSettleMs: 30 } });
    const s = host.start(shellSpec());
    const p = backend.last();
    const queued = Promise.all([s.write('ls'), s.press('enter')]);
    await settled(s.press('Ctrl+C'));
    expect(p.written).toEqual(['\x03']);
    p.output(prompt);
    await tick(40);
    await queued;
    expect(p.written).toEqual(['\x03', 'ls', '\r']);
  });

  it('sends multi-line text as a bracketed paste only when the program enabled it', async () => {
    const { backend, host } = makeHost({ extra: quick });
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output('\x1b]133;A\x07$ ');
    await s.write('a\nb');
    expect(p.written.pop()).toBe('a\nb'); // raw: mode off
    p.output('\x1b[?2004h');
    await s.write('one line');
    expect(p.written.pop()).toBe('one line'); // single line: raw
    await s.write('a\nb\r\nc\x1b[201~d');
    expect(p.written.pop()).toBe('\x1b[200~a\rb\rcd\x1b[201~');
    p.output('\x1b[?2004l');
    await s.write('x\ny');
    expect(p.written.pop()).toBe('x\ny');
  });

  it('press sends key sequences and follows the cursor-key mode', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    await s.press('up');
    await s.press('Home');
    p.output('\x1b[?1h'); // DECCKM on (full-screen programs)
    await s.press('up');
    await s.press('end');
    await s.press('tab');
    expect(p.written).toEqual(['\x1b[A', '\x1b[H', '\x1bOA', '\x1bOF', '\t']);
    expect(await codeOf(s.press('hyper+x'))).toBe('invalid_params');
  });

  it('write times out when the session never becomes ready', async () => {
    vi.useFakeTimers();
    const { backend, host } = makeHost({ loginEnv: {}, extra: { readyQuietMs: 10_000 } });
    const s = host.start(shellSpec());
    const result = s.write('late', { timeoutMs: 50 });
    const code = codeOf(result);
    await tick(60);
    expect(await code).toBe('timeout');
    await expect(result).rejects.toThrow(/did not become ready within 0\.1 s \(its shell has not shown a prompt\)/);
    expect(backend.last().written).toEqual([]);
    const e = host.start(execSpec());
    const execResult = e.write('late', { timeoutMs: 50 });
    const execCode = codeOf(execResult);
    await tick(60);
    expect(await execCode).toBe('timeout');
    await expect(execResult).rejects.toThrow(/\(its program is still starting\)/);
  });

  it('write and press reject `exited` for an exited session, also when it exits while waiting', async () => {
    const { backend, host } = makeHost({ extra: { readyQuietMs: 10_000 } });
    const s = host.start(shellSpec());
    const waiting = s.write('never');
    const pressed = s.press('enter');
    backend.last().exit(0);
    expect(await codeOf(waiting)).toBe('exited');
    expect(await codeOf(pressed)).toBe('exited');
    expect(await codeOf(s.write('x'))).toBe('exited');
    expect(await codeOf(s.press('enter'))).toBe('exited');
    expect(backend.last().written).toEqual([]);
  });

  it('press into an exec session still waiting for the login env is sent once it starts', async () => {
    let resolveEnv!: (env: Env) => void;
    const { backend, host } = makeHost({ loginEnv: new Promise<Env>((r) => (resolveEnv = r)) });
    const s = host.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: 'cat' });
    const pressed = s.press('enter');
    resolveEnv({});
    await pressed;
    expect(backend.last().written).toEqual(['\r']);
    expect(s.state).toBe('running');
  });
});

describe('HostedSession.runningProgram (fake backend)', () => {
  it('reports the foreground program the backend names, null when the shell is in front', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    await s.whenSpawned();
    const p = backend.last();
    p.foreground = 'claude';
    expect(await s.runningProgram()).toBe('claude');
    p.foreground = null;
    // That answer wins over the OSC 133 marks.
    p.output('\x1b]133;C\x07');
    expect(await s.runningProgram()).toBeNull();
    p.foreground = '';
    expect(await s.runningProgram()).toBe('');
  });

  it('without a foreground answer, a command runs between OSC 133 C and the next D or A', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    await s.whenSpawned();
    const p = backend.last();
    p.foreground = undefined;
    p.output('\x1b]133;A\x07$ \x1b]133;B\x07');
    expect(await s.runningProgram()).toBeNull();
    p.output('sleep 100\r\n\x1b]133;C\x07');
    expect(await s.runningProgram()).toBe('');
    p.output('\x1b]133;D;0\x07');
    expect(await s.runningProgram()).toBeNull();
    p.output('\x1b]133;C;cmdline=x\x07');
    expect(await s.runningProgram()).toBe('');
    p.output('\x1b]133;A\x07$ ');
    expect(await s.runningProgram()).toBeNull();
    // One whose check fails is decided by the marks too.
    p.output('\x1b]133;C\x07');
    p.foreground = () => Promise.reject(new Error('ps failed'));
    expect(await s.runningProgram()).toBe('');
  });

  it('is null once the session has exited, and before its process started', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    await s.whenSpawned();
    const p = backend.last();
    p.foreground = 'sleep';
    p.output('\x1b]133;C\x07');
    await p.exit(0);
    expect(await s.runningProgram()).toBeNull();

    // An exec session waits for the login environment before it spawns.
    let release!: (env: Env) => void;
    const { host: waiting } = makeHost({ loginEnv: new Promise<Env>((resolve) => (release = resolve)) });
    const pending = waiting.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: 'cat' });
    expect(pending.state).toBe('starting');
    expect(await pending.runningProgram()).toBeNull();
    release({});
  });

  it('is null when the session exits while the foreground check runs', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    await s.whenSpawned();
    const p = backend.last();
    let answer!: (name: string) => void;
    p.foreground = () => new Promise((resolve) => (answer = resolve));
    const check = s.runningProgram();
    await p.exit(0);
    answer('sleep');
    expect(await check).toBeNull();
  });

  it('repeated checks by the marks leave no exit waiter behind, and see an exit', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    await s.whenSpawned();
    const p = backend.last();
    p.foreground = undefined;
    const waiters = (): number => (s as unknown as { exitWaiters: unknown[] }).exitWaiters.length;
    p.output('\x1b]133;C\x07');
    for (let i = 0; i < 5; i++) {
      expect(await s.runningProgram()).toBe('');
      expect(await s.commandActivity()).toBe(true);
    }
    expect(waiters()).toBe(0);
    await p.exit(0);
    expect(await s.commandActivity()).toBe(false);
    expect(waiters()).toBe(0);
  });
});

describe('SessionHost restore', () => {
  it('keeps the rows of a history with emoji over a restart', async () => {
    const { backend, host } = makeHost();
    const session = host.start(shellSpec('s_old1'));
    const emoji = '😀🇺🇦1️⃣👍🏽👨‍👩‍👧❤️';
    // 12 columns each: whole rows of 120, rows that wrap at every column of the last ones, a blue background.
    backend.last().output(Array.from({ length: 40 }, (_, i) => `${i} ${'.'.repeat(i % 5)}${emoji.repeat(8 + (i % 4))}\x1b[44m${emoji}|\x1b[0m\r\n`).join(''));
    backend.last().output(`${emoji.repeat(10)}\r\n${emoji.repeat(10)}wrapped\r\n${emoji} $ \x1b[3A`);
    const history = (await session.history())!;
    const again = host.start(shellSpec('s_new1'), { prelude: history });
    expect(await again.readText()).toBe(await session.readText());
    expect((await again.readText()).split('\n').at(-1)).toBe(`${emoji} $`);
    expect((await again.history())!.replace(/(\x1b\[\d+[A-D])+$/, '')).toBe(history.replace(/(\x1b\[\d+[A-D])+$/, ''));
  });

  it('keeps all text of a history saved when an emoji took one column', async () => {
    const { host } = makeHost();
    const row = `${'😀'.repeat(100)}${'x'.repeat(20)}`;
    // As it was serialized then: a full row that wraps, one that does not, the cursor in the last row.
    const history = `first\r\n${row}wrapped\r\n${row}\r\n🚀 last\x1b[4D`;
    const session = host.start(shellSpec('s_old2'), { prelude: `${history}\x1b[0m\r\n── restarted ──\r\n` });
    expect(await session.readText()).toBe(['first', `${row}wrapped`, row, '🚀 last', '── restarted ──'].join('\n'));
  });

  it('writes the prelude before the program output', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec('s_pre1'), { prelude: 'old output\r\n── restarted ──\r\n' });
    backend.last().output('$ ');
    expect(await s.readText()).toBe(['old output', '── restarted ──', '$'].join('\n'));
    await host.dispose();
  });

  it('starts the process with the text it shows, below which the program goes on', async () => {
    const { backend, host } = makeHost();
    host.start(shellSpec('s_pre2'), { prelude: 'old output\r\n' });
    expect(backend.last().start.text).toBe('old output\r\n');
    host.start(shellSpec('s_pre3'));
    expect(backend.last().start.text).toBe('');
    host.start(shellSpec('s_pre4', '/no/such/folder'));
    expect(backend.last().start.text).toMatch(/^Folder \/no\/such\/folder no longer exists/);
    await host.dispose();
  });

  it('adds an exited session without a program that shows its text and rejects agent input', async () => {
    const { backend, host, events } = makeHost();
    const s = host.restoreExited(shellSpec('s_ex1'), 'old\r\nSession exited: the app was restarted\r\n', 3);
    await s.readText();
    expect(backend.last().start.program).toBeNull();
    expect(s.state).toBe('exited');
    expect(s.exitCode).toBe(3);
    expect(await s.readText()).toBe(['old', 'Session exited: the app was restarted'].join('\n'));
    await expect(s.write('x')).rejects.toMatchObject({ code: 'exited' });
    await expect(s.press('enter')).rejects.toMatchObject({ code: 'exited' });
    expect(events.onExit).not.toHaveBeenCalled();
    host.close(s.id);
    expect(host.get(s.id)).toBeUndefined();
  });
});

describe('SessionHost: the shell of each session (shellFor)', () => {
  const dir = '/data/shell-integration';
  const zsh: ShellSpec = { file: '/bin/zsh', args: ['-l'] };
  const dash: ShellSpec = { file: '/bin/dash', args: [] };
  const ownSpec = (id: string, shell: string | null): SessionSpec => ({ ...shellSpec(id), shell });

  it('asks shellFor for every shell session and keeps its shell, kind and integration', async () => {
    const asked: SessionSpec[] = [];
    const shellFor = (spec: SessionSpec): ShellStart => {
      asked.push(spec);
      return { shell: spec.shell === 'dash' ? dash : zsh, notice: null };
    };
    const { backend, host } = makeHost({ platform: 'linux', extra: { shellIntegrationDir: dir, shellFor } });
    const a = host.start(ownSpec('s_sha1', null));
    expect(backend.last().start.program).toBe('/bin/zsh');
    expect(backend.last().start.env!.ZDOTDIR).toBe('/data/shell-integration/zsh');
    const b = host.start(ownSpec('s_sha2', 'dash'));
    expect(backend.last().start.program).toBe('/bin/dash');
    expect(backend.last().start.env!.ZDOTDIR).toBeUndefined();
    expect(asked.map((s) => [s.id, s.shell])).toEqual([
      ['s_sha1', null],
      ['s_sha2', 'dash'],
    ]);
    expect([a.shell, a.shellKind, a.integrated]).toEqual([zsh, 'zsh', true]);
    expect([b.shell, b.shellKind, b.integrated]).toEqual([dash, null, false]);
    // An exec session runs no shell: shellFor is not asked.
    const e = host.start({ id: 's_sha3', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', exec: 'cat', shell: null });
    await e.whenSpawned();
    expect(asked).toHaveLength(2);
    expect([e.shell, e.shellKind, e.integrated]).toEqual([null, null, false]);
    await host.dispose();
  });

  it('a shell without the integration folder is started as given and counts as not integrated', async () => {
    const { backend, host } = makeHost({ platform: 'linux', extra: { shellFor: fixedShell(zsh) } });
    const s = host.start(shellSpec('s_shb1'));
    expect(backend.last().start.args).toEqual(['-l']);
    expect([s.shellKind, s.integrated]).toEqual(['zsh', false]);
    await host.dispose();
  });

  it("WSL's bash.exe on Windows is not injected and has no kind; Git Bash is bash", async () => {
    const wsl: ShellSpec = { file: 'C:\\Windows\\System32\\bash.exe', args: [] };
    const gitBash: ShellSpec = { file: 'C:\\Program Files\\Git\\bin\\bash.exe', args: ['--login', '-i'] };
    const shellFor = (spec: SessionSpec): ShellStart => ({ shell: spec.shell === 'wsl' ? wsl : gitBash, notice: null });
    const { backend, host } = makeHost({ platform: 'win32', extra: { shellIntegrationDir: 'C:\\data\\si', shellFor } });
    const w = host.start(ownSpec('s_shc1', 'wsl'));
    expect(backend.last().start.args).toEqual([]);
    expect([w.shellKind, w.integrated]).toEqual([null, false]);
    const g = host.start(ownSpec('s_shc2', 'git-bash'));
    expect(backend.last().start.args).toEqual(['--rcfile', 'C:/data/si/bash/mindal.bash']);
    expect([g.shellKind, g.integrated]).toEqual(['bash', true]);
    await host.dispose();
  });

  it("shows shellFor's notice before the shell's output", async () => {
    const notice = 'mindal: shell not found: /no/fish; started the default shell\r\n';
    const { backend, host } = makeHost({ extra: { shellFor: () => ({ shell: dash, notice }) } });
    const s = host.start(shellSpec('s_shd1'));
    expect(backend.last().start.text).toBe(notice);
    backend.last().output('$ ');
    expect(await s.readText()).toBe(['mindal: shell not found: /no/fish; started the default shell', '$'].join('\n'));
    await host.dispose();
  });

  it('waits for a shellFor promise before the spawn; agent input waits for it too', async () => {
    let resolve!: (start: ShellStart) => void;
    const { backend, host } = makeHost({ extra: { readyQuietMs: 20, shellFor: () => new Promise<ShellStart>((r) => (resolve = r)) } });
    const s = host.start(shellSpec('s_she1'));
    let spawned = false;
    void s.whenSpawned().then(() => (spawned = true));
    const written = s.write('echo hi');
    // A whole turn of the event loop: nothing spawns before the promise resolves.
    await new Promise((r) => setImmediate(r));
    expect(backend.started).toHaveLength(0);
    expect([s.state, s.shell, s.shellKind, spawned]).toEqual(['starting', null, null, false]);
    resolve({ shell: zsh, notice: null });
    await s.whenSpawned();
    expect(spawned).toBe(true);
    expect(backend.last().start.program).toBe('/bin/zsh');
    expect([s.state, s.shellKind]).toEqual(['running', 'zsh']);
    backend.last().output('% ');
    await written;
    expect(backend.last().written).toEqual(['echo hi']);
    await host.dispose();
  });

  it('a session closed while shellFor is pending never spawns; whenSpawned resolves', async () => {
    let resolve!: (start: ShellStart) => void;
    const { backend, host, events } = makeHost({ extra: { shellFor: () => new Promise<ShellStart>((r) => (resolve = r)) } });
    const s = host.start(shellSpec('s_shf1'));
    const spawned = s.whenSpawned();
    void host.close(s.id);
    resolve({ shell: zsh, notice: 'a notice\r\n' });
    await spawned;
    // The resolved shellFor's own continuation runs within this turn of the event loop.
    await new Promise((r) => setImmediate(r));
    expect(backend.started).toHaveLength(0);
    expect(s.state).toBe('exited');
    expect(events.onExit).not.toHaveBeenCalled();
    await host.dispose();
  });

  it('a shellFor that fails ends the session with a line saying so', async () => {
    const { backend, host, events } = makeHost({
      extra: {
        shellFor: (spec) => {
          if (spec.id === 's_shg1') throw new Error('no shell');
          return Promise.reject(new Error('no shell later'));
        },
      },
    });
    const a = host.start(shellSpec('s_shg1'));
    const b = host.start(shellSpec('s_shg2'));
    await b.whenSpawned();
    await Promise.all([a.readText(), b.readText()]);
    expect(backend.started).toHaveLength(0);
    expect((await a.readText()).split('\n')[0]).toBe('mindal: failed to start the shell: no shell');
    expect((await b.readText()).split('\n')[0]).toBe('mindal: failed to start the shell: no shell later');
    expect(events.onExit).toHaveBeenCalledWith('s_shg1', 1);
    expect(events.onExit).toHaveBeenCalledWith('s_shg2', 1);
    await host.dispose();
  });

  it('a spawn that throws after shellFor resolved ends the session with a line saying so', async () => {
    const { backend, host, events } = makeHost({ extra: { shellFor: () => Promise.resolve(null as unknown as ShellStart) } });
    const s = host.start(shellSpec('s_shi1'));
    await s.whenSpawned();
    await s.readText();
    expect(backend.started).toHaveLength(0);
    expect(s.state).toBe('exited');
    expect((await s.readText()).split('\n')[0]).toBe('mindal: failed to start the shell: No shell for s_shi1');
    expect(events.onExit).toHaveBeenCalledWith('s_shi1', 1);
    await host.dispose();
  });

  it('whenSpawned resolves at once for a running session and one restored as exited', async () => {
    const { host } = makeHost();
    const s = host.start(shellSpec('s_shh1'));
    await s.whenSpawned();
    const r = host.restoreExited(shellSpec('s_shh2'), 'old\r\n', 0);
    await r.whenSpawned();
    expect([s.state, r.state]).toEqual(['running', 'exited']);
    await host.dispose();
  });
});
