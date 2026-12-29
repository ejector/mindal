// SessionHost with a fake PTY backend: the bookkeeping around the process (output, OSC, exit,
// kill, environment). The same behaviour against real node-pty is in tests/integration.
import { homedir, tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Disposable, Env, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import { PROGRAM_STATUS_REPLY } from '../../src/core/program-status';
import { MindalError } from '../../src/core/protocol';
import { commandEndNonce, parseOsc633Line, parseOsc7, SessionHost, type SessionHostEvents, type SessionHostOptions, type SessionSpec, type ShellStart } from '../../src/core/session-host';
import type { ShellSpec } from '../../src/core/shell';

class FakePty implements PtyProcess {
  readonly pid = 4242;
  readonly written: Array<string | Buffer> = [];
  readonly signals: string[] = [];
  readonly sizes: Array<[number, number]> = [];
  /** When set, `kill` records the signal and then throws it synchronously. */
  killError: Error | null = null;
  /** Set by a test to tell the foreground program (absent: the PTY cannot tell, like a fake without it). */
  foreground?: () => Promise<string | null | undefined>;
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  constructor(readonly options: PtySpawnOptions) {}
  write(data: string | Buffer): void {
    this.written.push(data);
  }
  resize(cols: number, rows: number): void {
    this.sizes.push([cols, rows]);
  }
  onData(listener: (data: string) => void): Disposable {
    this.dataListeners.push(listener);
    return { dispose: () => {} };
  }
  onExit(listener: (exit: PtyExit) => void): Disposable {
    this.exitListeners.push(listener);
    return { dispose: () => {} };
  }
  kill(signal?: NodeJS.Signals): void {
    this.signals.push(signal ?? 'SIGHUP');
    if (this.killError) throw this.killError;
  }
  output(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
  exit(exit: PtyExit): void {
    for (const l of this.exitListeners) l(exit);
  }
}

class FakeBackend implements PtyBackend {
  readonly spawned: FakePty[] = [];
  fail: Error | null = null;
  spawn(options: PtySpawnOptions): PtyProcess {
    if (this.fail) throw this.fail;
    const p = new FakePty(options);
    this.spawned.push(p);
    return p;
  }
  last(): FakePty {
    return this.spawned[this.spawned.length - 1]!;
  }
}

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

describe('SessionHost (fake PTY)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('spawns the shell with the session environment and default size', () => {
    const { backend, host } = makeHost({ platform: 'linux' });
    const s = host.start(shellSpec());
    const p = backend.last();
    expect(p.options.file).toBe('/bin/bash');
    expect(p.options.args).toEqual(['--noprofile', '--norc']);
    expect(p.options.cwd).toBe(tmpdir());
    expect([p.options.cols, p.options.rows]).toEqual([120, 30]);
    expect(p.options.env).toMatchObject({
      MINDAL_SESSION_ID: 's_aaaa',
      MINDAL_WORKSPACE_ID: 'ws_bbbb',
      MINDAL_SOCKET: '/data/mindal.sock',
      MINDAL_BIN: '/data/bin',
      PATH: '/data/bin:/usr/bin:/bin',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    });
    expect(p.options.env.CLAUDECODE).toBeUndefined();
    expect(s.state).toBe('running');
    expect(() => host.start(shellSpec())).toThrow(/already started/);
  });

  it('gives every session MINDAL_RUN_ID when the host has a run id, and none without one', () => {
    const { backend, host } = makeHost({ platform: 'linux', extra: { runId: 'run123' } });
    host.start(shellSpec());
    expect(backend.last().options.env.MINDAL_RUN_ID).toBe('run123');
    const plain = makeHost({ platform: 'linux' });
    plain.host.start(shellSpec());
    expect(plain.backend.last().options.env.MINDAL_RUN_ID).toBeUndefined();
  });

  it('rootPids gives the PTY root PID of running sessions only', () => {
    const { backend, host } = makeHost({ platform: 'linux' });
    host.start(shellSpec('s_aaaa'));
    const first = backend.last();
    host.start(shellSpec('s_cccc'));
    expect(host.rootPids()).toEqual(new Map([['s_aaaa', first.pid], ['s_cccc', backend.last().pid]]));
    first.exit({ exitCode: 0 });
    expect([...host.rootPids().keys()]).toEqual(['s_cccc']);
  });

  it('feeds output to the headless terminal and listeners; reports OSC 0/2 title and OSC 7 cwd', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const chunks: string[] = [];
    s.onOutput((d) => chunks.push(d));
    backend.last().output('hello\r\n\x1b]0;first\x07\x1b]2;second\x07\x1b]7;file://host/c/tmp/a%20b\x07world\r\n');
    await s.flush();
    expect(chunks.join('')).toContain('hello');
    expect(s.readText()).toEqual(['hello', 'world']);
    expect(events.onTitle).toHaveBeenNthCalledWith(1, 's_aaaa', 'first');
    expect(events.onTitle).toHaveBeenNthCalledWith(2, 's_aaaa', 'second');
    // On Windows a Git Bash path becomes a Windows one.
    expect(events.onCwd).toHaveBeenCalledWith('s_aaaa', process.platform === 'win32' ? 'C:/tmp/a b' : '/c/tmp/a b');
    expect(s.serialize()).toContain('hello');
  });

  it('reports the start (OSC 133 C) and the end of a command line: OSC 133 D or A after a C, once', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output('\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await s.flush();
    expect(events.onCommandEnd).not.toHaveBeenCalled();
    expect(events.onCommandStart).not.toHaveBeenCalled();
    p.output('\x1b]133;C\x07out\r\n\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await s.flush();
    expect(events.onCommandStart).toHaveBeenCalledWith('s_aaaa', null);
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    expect(events.onCommandEnd).toHaveBeenCalledWith('s_aaaa', 0);
    p.output('\x1b]133;C\x07\x1b]133;A\x07$ ');
    await s.flush();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(2);
    p.output('\x1b]133;C\x07');
    await s.flush();
    host.close('s_aaaa');
    p.output('\x1b]133;C\x07\x1b]133;D;0\x07');
    await s.flush();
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
    await s.flush();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', 'claude --model opus "a; b\\c"');
    p.output('\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;C\x07');
    await s.flush();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', null);
    // An E whose C never came is forgotten at the next prompt.
    p.output(`\x1b]133;D;0\x07\x1b]633;E;stale;${nonce}\x07\x1b]133;A\x07$ \x1b]133;C\x07`);
    await s.flush();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', null);
    // Other OSC 633 messages change nothing.
    p.output(`\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]633;E;ls -l;${nonce}\x07\x1b]633;P;Cwd=/x\x07\x1b]133;C\x07`);
    await s.flush();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', 'ls -l');
    // An E without the nonce, or with another one, was printed by a program: the C has no line.
    for (const e of ['E;claude evil', 'E;claude evil;guess', `E;claude evil;${nonce}x`]) {
      p.output(`\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]633;${e}\x07\x1b]133;C\x07`);
      await s.flush();
      expect(events.onCommandStart, e).toHaveBeenLastCalledWith('s_aaaa', null);
    }
  });

  it('a C while a command line runs starts nothing (a program printed it); D reports its exit code', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output(`\x1b]133;A\x07$ \x1b]633;E;claude;${s.nonce}\x07\x1b]133;C\x07`);
    await s.flush();
    expect(events.onCommandStart).toHaveBeenCalledTimes(1);
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', 'claude');
    // Even with the right nonce (a program cannot know it): ignored while the line runs.
    p.output(`\x1b]633;E;claude evil;${s.nonce}\x07\x1b]133;C\x07\x1b]133;C\x07`);
    await s.flush();
    expect(events.onCommandStart).toHaveBeenCalledTimes(1);
    expect(events.onCommandEnd).not.toHaveBeenCalled();
    p.output('\x1b]133;D;143\x07\x1b]133;A\x07$ ');
    await s.flush();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    expect(events.onCommandEnd).toHaveBeenLastCalledWith('s_aaaa', 143);
    // The E seen while the line ran is not the next line's.
    p.output('\x1b]133;C\x07');
    await s.flush();
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', null);
    // An A after a C, or a D without a code, ends it with no exit code.
    p.output('\x1b]133;A\x07$ \x1b]133;C\x07\x1b]133;D\x07');
    await s.flush();
    expect(events.onCommandEnd).toHaveBeenNthCalledWith(2, 's_aaaa', null);
    expect(events.onCommandEnd).toHaveBeenNthCalledWith(3, 's_aaaa', null);
  });

  it("a foreign C before the shell's own E and C (the user's shell integration) still gets the line", async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    // iTerm2's or Powerlevel10k's preexec hook sends its C before Mindal's E and C.
    p.output(`\x1b]133;A\x07$ \x1b]133;C;foreign\x07\x1b]633;E;claude --model opus;${s.nonce}\x07\x1b]133;C\x07`);
    await s.flush();
    expect(events.onCommandStart).toHaveBeenCalledTimes(2);
    expect(events.onCommandStart).toHaveBeenNthCalledWith(1, 's_aaaa', null);
    expect(events.onCommandStart).toHaveBeenLastCalledWith('s_aaaa', 'claude --model opus');
    // Once the command has its line, nothing replaces it: not even an E with the nonce.
    p.output(`\x1b]633;E;claude evil;${s.nonce}\x07\x1b]133;C\x07\x1b]133;C\x07`);
    await s.flush();
    expect(events.onCommandStart).toHaveBeenCalledTimes(2);
    expect(events.onCommandEnd).not.toHaveBeenCalled();
    p.output(`\x1b]133;D;0;${s.nonce}\x07\x1b]133;A\x07$ `);
    await s.flush();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    // A C without a line while a command without one runs still changes nothing.
    p.output('\x1b]133;C\x07\x1b]133;C\x07');
    await s.flush();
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
    await s.flush();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    expect(onLineEnd).not.toHaveBeenCalled();
    // The shell's D comes later: the line ends, with its code.
    p.output(`\x1b]133;D;130;${s.nonce}\x07\x1b]133;A\x07$ `);
    await s.flush();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(1);
    expect(onLineEnd).toHaveBeenCalledTimes(1);
    expect(onLineEnd).toHaveBeenLastCalledWith('s_aaaa', 130);
    // The usual order: the shell's D ends both, the command first.
    p.output(`\x1b]633;E;ls;${s.nonce}\x07\x1b]133;C\x07\x1b]133;D;0;${s.nonce}\x07`);
    await s.flush();
    expect(events.onCommandEnd).toHaveBeenCalledTimes(2);
    expect(events.onCommandEnd).toHaveBeenLastCalledWith('s_aaaa', 0);
    expect(onLineEnd).toHaveBeenLastCalledWith('s_aaaa', 0);
    expect(commandEndNonce('D;0;abc')).toBe('abc');
    expect(commandEndNonce('D;0')).toBeNull();
  });

  it("parseOsc633Line unescapes VS Code's escapes and gives the nonce", () => {
    expect(parseOsc633Line('E;a\\\\b\\x3bc\\x0ad\\x1B')).toEqual({ line: 'a\\b;c\nd\x1b', nonce: null });
    expect(parseOsc633Line('E;')).toEqual({ line: '', nonce: null });
    expect(parseOsc633Line('E;x;nonce')).toEqual({ line: 'x', nonce: 'nonce' });
    expect(parseOsc633Line('E;x;')).toEqual({ line: 'x', nonce: '' });
    expect(parseOsc633Line('A')).toBeNull();
    expect(parseOsc633Line('P;Cwd=/x')).toBeNull();
  });

  it("answers the program's terminal queries itself, once each, by writing to the PTY", async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output('abc\x1b[6n\x1b[c\x1b[>c\x1b[5n\x1b[?2004$p\x1b]11;?\x07\x1b]10;?\x1b\\');
    await s.flush();
    expect(p.written).toEqual([
      '\x1b[1;4R',
      '\x1b[?1;2c',
      '\x1b[>0;276;0c',
      '\x1b[0n',
      '\x1b[?2004;2$y',
      '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\',
      '\x1b]10;rgb:cccc/cccc/cccc\x1b\\',
    ]);
    // Not after the process has exited.
    p.exit({ exitCode: 0 });
    p.written.length = 0;
    s.notice('\x1b[6n');
    await s.flush();
    expect(p.written).toEqual([]);
  });

  it('answers a query split across PTY chunks exactly once', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    for (const chunk of ['\x1b[6', 'n', '\x1b]11;', '?\x07']) {
      p.output(chunk);
      await s.flush();
    }
    expect(p.written).toEqual(['\x1b[1;1R', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\']);
  });

  it('answers the support query of the Program Status Protocol once, ended by BEL or ST, whole or split', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    for (const query of [['\x1b]7501;?\x07'], ['\x1b]7501;?\x1b\\'], ['\x1b]75', '01;', '?\x1b', '\\']]) {
      p.written.length = 0;
      for (const chunk of query) p.output(chunk);
      await s.flush();
      expect(p.written, query.join('|')).toEqual([PROGRAM_STATUS_REPLY]);
    }
  });

  it('reports what a program states (OSC 7501), ended by BEL or ST, whole or split; not what is no report', async () => {
    const onProgramStatus = vi.fn();
    const { backend, host } = makeHost({ events: { onProgramStatus } });
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output('\x1b]7501;state=working:app=claude-code\x07');
    p.output('\x1b]7501;state=blocked:id=a/b:app=codex\x1b\\');
    for (const chunk of ['\x1b]7501;sta', 'te=done:app=cla', 'ude-code\x1b', '\\']) p.output(chunk);
    p.output('\x1b]7501;state=busy\x07\x1b]7501;\x07');
    await s.flush();
    expect(onProgramStatus.mock.calls).toEqual([
      ['s_aaaa', { state: 'working', id: '', app: 'claude-code' }],
      ['s_aaaa', { state: 'blocked', id: 'a/b', app: 'codex' }],
      ['s_aaaa', { state: 'done', id: '', app: 'claude-code' }],
    ]);
    expect(p.written).toEqual([]);
  });

  it('a killed or exited session neither answers nor reports OSC 7501', async () => {
    const onProgramStatus = vi.fn();
    const { backend, host } = makeHost({ events: { onProgramStatus } });
    const output = '\x1b]7501;?\x07\x1b]7501;state=working:app=claude-code\x07';
    const killed = host.start(shellSpec());
    killed.kill();
    backend.last().output(output);
    await killed.flush();
    expect(backend.last().written).toEqual([]);
    const exited = host.start(shellSpec('s_bbbb'));
    backend.last().output(output);
    // The exit comes before the terminal has parsed the output.
    backend.last().exit({ exitCode: 0 });
    await exited.flush();
    expect(backend.last().written).toEqual([]);
    expect(onProgramStatus).not.toHaveBeenCalled();
  });

  it('keeps the colours the program set for the window, not in the serialized terminal', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    backend.last().output('\x1b]11;#102030\x07hi');
    await s.flush();
    expect(s.colorSequences()).toContain('\x1b]11;rgb:1010/2020/3030\x1b\\');
    expect(s.serialize()).not.toContain('\x1b]11');
  });

  it('readText joins wrapped rows, trims trailing blanks and returns the last N lines', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    s.resize(10, 5);
    expect(backend.last().sizes).toEqual([[10, 5]]);
    backend.last().output('one\r\n0123456789abcdef\r\nthree   \r\n\r\n');
    await s.flush();
    expect(s.readText()).toEqual(['one', '0123456789abcdef', 'three']);
    expect(s.readText(2)).toEqual(['0123456789abcdef', 'three']);
    expect(s.readText(0)).toEqual([]);
  });

  it('passes user input to a running process only', () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    s.input('ls\r');
    expect(backend.last().written).toEqual(['ls\r']);
    backend.last().exit({ exitCode: 0 });
    s.input('more');
    expect(backend.last().written).toEqual(['ls\r']);
  });

  it('writes the exit line and reports the exit code (signals as 128 + n)', async () => {
    const { backend, host, events } = makeHost();
    const a = host.start(shellSpec('s_a001'));
    const chunks: string[] = [];
    a.onOutput((d) => chunks.push(d));
    backend.last().exit({ exitCode: 3 });
    await a.flush();
    expect(a.state).toBe('exited');
    expect(a.exitCode).toBe(3);
    expect(chunks.join('')).toContain('[Session exited (code 3)]');
    expect(a.readText()).toContain('[Session exited (code 3)]');
    expect(events.onExit).toHaveBeenCalledWith('s_a001', 3);

    const b = host.start(shellSpec('s_a002'));
    backend.last().exit({ exitCode: 0, signal: 9 });
    expect(b.exitCode).toBe(137);
    expect(events.onExit).toHaveBeenCalledWith('s_a002', 137);
  });

  it('starts in the home folder with a notice when the cwd is missing', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec('s_aaaa', '/no/such/folder'));
    await s.flush();
    expect(backend.last().options.cwd).toBe(homedir());
    expect(s.readText()[0]).toBe(`Folder /no/such/folder no longer exists; started in ${homedir()}.`);
    expect(events.onCwd).toHaveBeenCalledWith('s_aaaa', homedir());
  });

  it('runs exec sessions with the captured login env once it is available', async () => {
    let resolveEnv!: (env: Env) => void;
    const { backend, host } = makeHost({ loginEnv: new Promise<Env>((r) => (resolveEnv = r)), platform: 'linux' });
    const s = host.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: `sh -c 'exit 3'` });
    expect(s.state).toBe('starting');
    expect(backend.spawned).toHaveLength(0);
    resolveEnv({ PATH: '/login/bin', LOGIN: 'yes', CLAUDECODE: '1' });
    await vi.waitFor(() => expect(backend.spawned).toHaveLength(1));
    const p = backend.last();
    expect(p.options.file).toBe('/bin/sh');
    expect(p.options.env).toMatchObject({ LOGIN: 'yes', PATH: '/data/bin:/login/bin', MINDAL_SESSION_ID: 's_eeee' });
    expect(p.options.env.CLAUDECODE).toBeUndefined();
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
    expect(backend.spawned).toHaveLength(0);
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
    await vi.waitFor(() => expect(backend.spawned).toHaveLength(1));
    expect(backend.last().options.file).toBe('C:\\Windows\\cmd.exe');
    backend.last().exit({ exitCode: 9009 });
    await s.flush();
    expect(s.exitCode).toBe(127);
    expect(events.onExit).toHaveBeenCalledWith('s_eeee', 127);
    const text = s.readText();
    const notice = text.indexOf('mindal: command not found: nosuchprog');
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('[Session exited (code 127)]')).toBeGreaterThan(notice);
  });

  it('isolates errors thrown by the event callbacks', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const boom = () => {
      throw new Error('boom');
    };
    const { backend, host } = makeHost({ events: { onTitle: boom, onCwd: boom, onExit: boom } });
    const s = host.start(shellSpec('s_aaaa', '/no/such/folder'));
    backend.last().output('\x1b]0;title\x07\x1b]7;file:///c/tmp\x07after\r\n');
    await s.flush();
    expect(s.readText()).toContain('after');
    backend.last().exit({ exitCode: 0 });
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
    backend.fail = new Error('posix_spawn failed');
    const s = host.start({ id: 's_eeee', workspace: 'ws_bbbb', cwd: tmpdir(), mode: 'exec', shell: null, exec: 'sleep 10' });
    await s.whenExited();
    expect(s.exitCode).toBe(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('a closed session no longer reports title or cwd', async () => {
    const { backend, host, events } = makeHost();
    const s = host.start(shellSpec());
    host.close('s_aaaa');
    backend.last().output('\x1b]0;late\x07\x1b]7;file:///tmp\x07');
    await s.flush();
    expect(events.onTitle).not.toHaveBeenCalled();
    expect(events.onCwd).not.toHaveBeenCalled();
  });

  it('reports a failed spawn as an exit with code 1 and a notice', async () => {
    const { backend, host, events } = makeHost();
    backend.fail = new Error('posix_spawn failed');
    const s = host.start(shellSpec());
    await s.flush();
    expect(s.state).toBe('exited');
    expect(s.readText().join('\n')).toContain('mindal: failed to start /bin/bash: posix_spawn failed');
    expect(events.onExit).toHaveBeenCalledWith('s_aaaa', 1);
  });

  it('close sends SIGHUP, then SIGKILL after the grace period, and does not report the exit', async () => {
    const { backend, host, events } = makeHost({ killGraceMs: 30 });
    host.start(shellSpec());
    const p = backend.last();
    host.close('s_aaaa');
    expect(host.get('s_aaaa')).toBeUndefined();
    expect(p.signals).toEqual(['SIGHUP']);
    await vi.waitFor(() => expect(p.signals).toEqual(['SIGHUP', 'SIGKILL']));
    p.exit({ exitCode: 0, signal: 9 });
    expect(events.onExit).not.toHaveBeenCalled();
  });

  it('close still sends SIGKILL to the tree after the grace period when the process exited after SIGHUP', async () => {
    vi.useFakeTimers();
    const { backend, host, events } = makeHost({ killGraceMs: 30 });
    const s = host.start(shellSpec());
    const p = backend.last();
    host.close('s_aaaa');
    p.exit({ exitCode: 0, signal: 1 });
    expect(s.state).toBe('exited');
    vi.advanceTimersByTime(29);
    expect(p.signals).toEqual(['SIGHUP']);
    vi.advanceTimersByTime(1);
    // Jobs that ignored SIGHUP may outlive the shell; the backend skips groups that are gone.
    expect(p.signals).toEqual(['SIGHUP', 'SIGKILL']);
    expect(events.onExit).not.toHaveBeenCalled();
  });

  it('close with history resolves the snapshot of the output before the kill, without the exit line or later output', async () => {
    const { backend, host } = makeHost({ killGraceMs: 30 });
    const s = host.start(shellSpec());
    const p = backend.last();
    p.output('\x1b[?1049hfull screen\x1b[?1049l$ echo before\r\nbefore\r\n$ ');
    const history = host.close('s_aaaa', { history: true });
    // Printed after the kill (a SIGHUP handler), then the exit line: neither is in the history.
    p.output('after the kill\r\n');
    p.exit({ exitCode: 0, signal: 1 });
    const text = await history;
    expect(text).toContain('before');
    expect(text).not.toContain('after the kill');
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

  it('dispose kills all sessions, sends SIGKILL to their trees once they are gone and resolves', async () => {
    const { backend, host } = makeHost({ killGraceMs: 10_000 });
    host.start(shellSpec('s_a001'));
    host.start(shellSpec('s_a002'));
    const done = host.dispose();
    for (const p of backend.spawned) {
      expect(p.signals).toEqual(['SIGHUP']);
      p.exit({ exitCode: 0, signal: 1 });
    }
    await done;
    // The app exits next: jobs left behind get SIGKILL now, not after the 10 s grace period.
    for (const p of backend.spawned) expect(p.signals).toEqual(['SIGHUP', 'SIGKILL']);
    expect(host.ids()).toEqual([]);
  });

  it('dispose also sends the pending SIGKILL of a session closed just before', async () => {
    const { backend, host } = makeHost({ killGraceMs: 10_000 });
    host.start(shellSpec('s_a001'));
    const p = backend.last();
    host.close('s_a001');
    p.exit({ exitCode: 0, signal: 1 });
    expect(p.signals).toEqual(['SIGHUP']);
    await host.dispose();
    expect(p.signals).toEqual(['SIGHUP', 'SIGKILL']);
  });

  it('a kill that throws synchronously is logged and does not stop dispose from killing the other sessions', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { backend, host } = makeHost({ killGraceMs: 10_000 });
    host.start(shellSpec('s_a001'));
    host.start(shellSpec('s_a002'));
    const [first, second] = backend.spawned as [FakePty, FakePty];
    first.killError = new Error('pty gone');
    const done = host.dispose();
    expect(second.signals).toEqual(['SIGHUP']);
    for (const p of backend.spawned) p.exit({ exitCode: 0, signal: 1 });
    await done;
    expect(first.signals).toEqual(['SIGHUP', 'SIGKILL']);
    expect(second.signals).toEqual(['SIGHUP', 'SIGKILL']);
    expect(error).toHaveBeenCalledTimes(2);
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

describe('SessionHost readiness, write and press (fake PTY)', () => {
  const quick = { readyQuietMs: 60, integratedReadyQuietMs: 200, promptSettleMs: 30, execReadyMaxMs: 300 };
  const prompt = '\x1b]133;A\x07$ ';
  // Timing tests run on fake timers: `tick` also runs the headless terminal's parser.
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
    expect(p.options.env.ZDOTDIR).toBe('/data/shell-integration/zsh');
    // The scripts send the session's nonce with each command line.
    expect(p.options.env.MINDAL_NONCE).toBe(s.nonce);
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
    expect(backend.last().options.file).toBe('/bin/dash');
    expect(backend.last().options.env.MINDAL_NONCE).toBeUndefined();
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
    backend.last().exit({ exitCode: 0 });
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

describe('HostedSession.runningProgram (fake PTY)', () => {
  it('reports the foreground program the PTY names, null when the shell is in front', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.foreground = async () => 'claude';
    expect(await s.runningProgram()).toBe('claude');
    p.foreground = async () => null;
    // The PTY's answer wins over the OSC 133 marks.
    p.output('\x1b]133;C\x07');
    expect(await s.runningProgram()).toBeNull();
    p.foreground = async () => '';
    expect(await s.runningProgram()).toBe('');
  });

  it('without a foreground answer, a command runs between OSC 133 C and the next D or A', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.foreground = async () => undefined;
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
    // A PTY without `foreground` (and one whose check fails) is decided by the marks too.
    delete p.foreground;
    p.output('\x1b]133;C\x07');
    expect(await s.runningProgram()).toBe('');
    p.foreground = () => Promise.reject(new Error('ps failed'));
    expect(await s.runningProgram()).toBe('');
  });

  it('is null once the session has exited, and before its process started', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.foreground = async () => 'sleep';
    p.output('\x1b]133;C\x07');
    p.exit({ exitCode: 0 });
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
    const p = backend.last();
    let answer!: (name: string) => void;
    p.foreground = () => new Promise((resolve) => (answer = resolve));
    const check = s.runningProgram();
    p.exit({ exitCode: 0 });
    answer('sleep');
    expect(await check).toBeNull();
  });

  it('repeated checks by the marks leave no exit waiter behind, and an exit still ends a pending one', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec());
    const p = backend.last();
    p.foreground = async () => undefined;
    const waiters = (): number => (s as unknown as { exitWaiters: unknown[] }).exitWaiters.length;
    p.output('\x1b]133;C\x07');
    for (let i = 0; i < 5; i++) {
      expect(await s.runningProgram()).toBe('');
      expect(await s.commandActivity()).toBe(true);
    }
    expect(waiters()).toBe(0);
    const pending = s.commandActivity();
    p.exit({ exitCode: 0 });
    expect(await pending).toBe(false);
    expect(waiters()).toBe(0);
  });
});

describe('SessionHost restore', () => {
  it('writes the prelude before the program output', async () => {
    const { backend, host } = makeHost();
    const s = host.start(shellSpec('s_pre1'), { prelude: 'old output\r\n── restarted ──\r\n' });
    backend.last().output('$ ');
    await s.flush();
    expect(s.readText()).toEqual(['old output', '── restarted ──', '$']);
    await host.dispose();
  });

  it('asks the PTY to keep the text the terminal shows (ConPTY would clear it) only when there is some', async () => {
    const { backend, host } = makeHost();
    host.start(shellSpec('s_pre2'), { prelude: 'old output\r\n' });
    expect(backend.last().options.inheritCursor).toBe(true);
    host.start(shellSpec('s_pre3'));
    expect(backend.last().options.inheritCursor).toBe(false);
    host.start(shellSpec('s_pre4', '/no/such/folder'));
    expect(backend.last().options.inheritCursor).toBe(true);
    await host.dispose();
  });

  it('adds an exited session without a process that shows its text and rejects agent input', async () => {
    const { backend, host, events } = makeHost();
    const s = host.restoreExited(shellSpec('s_ex1'), 'old\r\nSession exited: the app was restarted\r\n', 3);
    await s.flush();
    expect(backend.spawned).toHaveLength(0);
    expect(s.state).toBe('exited');
    expect(s.exitCode).toBe(3);
    expect(s.readText()).toEqual(['old', 'Session exited: the app was restarted']);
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
    expect(backend.last().options.file).toBe('/bin/zsh');
    expect(backend.last().options.env.ZDOTDIR).toBe('/data/shell-integration/zsh');
    const b = host.start(ownSpec('s_sha2', 'dash'));
    expect(backend.last().options.file).toBe('/bin/dash');
    expect(backend.last().options.env.ZDOTDIR).toBeUndefined();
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
    expect(backend.last().options.args).toEqual(['-l']);
    expect([s.shellKind, s.integrated]).toEqual(['zsh', false]);
    await host.dispose();
  });

  it("WSL's bash.exe on Windows is not injected and has no kind; Git Bash is bash", async () => {
    const wsl: ShellSpec = { file: 'C:\\Windows\\System32\\bash.exe', args: [] };
    const gitBash: ShellSpec = { file: 'C:\\Program Files\\Git\\bin\\bash.exe', args: ['--login', '-i'] };
    const shellFor = (spec: SessionSpec): ShellStart => ({ shell: spec.shell === 'wsl' ? wsl : gitBash, notice: null });
    const { backend, host } = makeHost({ platform: 'win32', extra: { shellIntegrationDir: 'C:\\data\\si', shellFor } });
    const w = host.start(ownSpec('s_shc1', 'wsl'));
    expect(backend.last().options.args).toEqual([]);
    expect([w.shellKind, w.integrated, w.inWsl]).toEqual([null, false, true]);
    const g = host.start(ownSpec('s_shc2', 'git-bash'));
    expect(backend.last().options.args).toEqual(['--rcfile', 'C:/data/si/bash/mindal.bash']);
    expect([g.shellKind, g.integrated, g.inWsl]).toEqual(['bash', true, false]);
    await host.dispose();
  });

  it('knows a shell in WSL by wsl.exe, on Windows only', async () => {
    for (const [platform, file, inWsl] of [
      ['win32', 'C:\\Windows\\System32\\wsl.exe', true],
      ['win32', 'wsl', true],
      ['win32', 'C:\\tools\\notwsl.exe', false],
      ['linux', '/usr/bin/wsl', false],
    ] as const) {
      const { host } = makeHost({ platform, extra: { shellFor: fixedShell({ file, args: [] }) } });
      expect(host.start(shellSpec('s_shw1')).inWsl, file).toBe(inWsl);
      await host.dispose();
    }
  });

  it("writes shellFor's notice into the terminal before the shell's output", async () => {
    const notice = 'mindal: shell not found: /no/fish; started the default shell\r\n';
    const { backend, host } = makeHost({ extra: { shellFor: () => ({ shell: dash, notice }) } });
    const s = host.start(shellSpec('s_shd1'));
    // Text shown before the spawn: the PTY keeps it (ConPTY would clear it).
    expect(backend.last().options.inheritCursor).toBe(true);
    backend.last().output('$ ');
    await s.flush();
    expect(s.readText()).toEqual(['mindal: shell not found: /no/fish; started the default shell', '$']);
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
    expect(backend.spawned).toHaveLength(0);
    expect([s.state, s.shell, s.shellKind, spawned]).toEqual(['starting', null, null, false]);
    resolve({ shell: zsh, notice: null });
    await vi.waitFor(() => expect(spawned).toBe(true));
    expect(backend.last().options.file).toBe('/bin/zsh');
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
    expect(backend.spawned).toHaveLength(0);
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
    await Promise.all([a.flush(), b.flush()]);
    expect(backend.spawned).toHaveLength(0);
    expect(a.readText()[0]).toBe('mindal: failed to start the shell: no shell');
    expect(b.readText()[0]).toBe('mindal: failed to start the shell: no shell later');
    expect(events.onExit).toHaveBeenCalledWith('s_shg1', 1);
    expect(events.onExit).toHaveBeenCalledWith('s_shg2', 1);
    await host.dispose();
  });

  it('a spawn that throws after shellFor resolved ends the session with a line saying so', async () => {
    // A null start makes spawn throw before the PTY is asked for one.
    const { backend, host, events } = makeHost({ extra: { shellFor: () => Promise.resolve(null as unknown as ShellStart) } });
    const s = host.start(shellSpec('s_shi1'));
    await s.whenSpawned();
    await s.flush();
    expect(backend.spawned).toHaveLength(0);
    expect(s.state).toBe('exited');
    expect(s.readText()[0]).toBe('mindal: failed to start the shell: No shell for s_shi1');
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
