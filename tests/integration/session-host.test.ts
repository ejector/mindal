// SessionHost against real hosts with a clean bash (`--noprofile --norc`).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { liveTreeGroups, parseProcessTable, readProcessTable, type TreeMember } from '../../src/core/process-tree';
import { SessionHost, type HostedSession, type SessionHostOptions, type SessionSpec } from '../../src/core/session-host';
import { HostBackend } from '../../src/core/session-backend';
import { HOST_PROGRAM, hostBackend, isAlive, until } from '../host-process';
import { sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
const root = mkdtempSync(join(tmpdir(), 'mindal-host-'));
const binDir = join(root, 'bin');
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The first letter of a process's `ps` state (`Z` for a zombie), or `gone`. */
function processState(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().charAt(0) || 'gone';
  } catch {
    return 'gone'; // `ps -p` exits 1 when the PID is not in the table.
  }
}

const events = { cwd: [] as string[], titles: [] as string[], exits: [] as Array<[string, number]> };
let host: SessionHost;

function makeHost(options: Partial<SessionHostOptions> = {}): SessionHost {
  events.cwd = [];
  events.titles = [];
  events.exits = [];
  const leaked = { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', MINDAL_SOCKET: '/parent.sock', ELECTRON_RUN_AS_NODE: '1' };
  host = new SessionHost({
    backend: hostBackend(root),
    shellFor: () => ({ shell: { file: '/bin/bash', args: ['--noprofile', '--norc'] }, notice: null }),
    shellEnv: { ...sanitizedEnv(), ...leaked, PS1: '$ ' },
    loginEnv: { ...sanitizedEnv(), ...leaked, LOGIN_PROBE: 'login' },
    socket: join(root, 'mindal.sock'),
    binDir,
    killGraceMs: 500,
    events: {
      onCwd: (_id, cwd) => events.cwd.push(cwd),
      onTitle: (_id, title) => events.titles.push(title),
      onExit: (id, code) => events.exits.push([id, code]),
    },
    ...options,
  });
  return host;
}

afterEach(async () => {
  await host?.dispose();
});

let counter = 0;
const shell = (cwd = root): SessionSpec => ({ id: `s_sh${++counter}`, workspace: 'ws_test', cwd, mode: 'shell', exec: null, shell: null });
const exec = (command: string, cwd = root): SessionSpec => ({ id: `s_ex${++counter}`, workspace: 'ws_test', cwd, mode: 'exec', exec: command, shell: null });

async function waitForLine(s: HostedSession, predicate: (line: string) => boolean, timeout = 10_000): Promise<string> {
  return vi.waitFor(
    async () => {
      const text = await s.readText();
      const line = text.split('\n').find(predicate);
      if (line === undefined) throw new Error(`no matching line in:\n${text}`);
      return line;
    },
    { timeout, interval: 25 },
  );
}

describe.runIf(posix)('SessionHost (real hosts)', () => {
  it('runs a shell and reads its output', async () => {
    const s = makeHost().start(shell());
    s.input(`echo hel''lo\r`);
    await waitForLine(s, (l) => l === 'hello');
    expect(s.state).toBe('running');
    expect(s.pid).toBeGreaterThan(0);
  });

  it('follows OSC 0/2 titles and OSC 7 cwd', async () => {
    const s = makeHost().start(shell());
    s.input(`printf '\\033]0;first title\\007'; printf '\\033]2;second\\007'; printf '\\033]7;file://%s/tmp/osc%%20dir\\007'; echo osc-done\r`);
    await waitForLine(s, (l) => l === 'osc-done');
    expect(events.titles).toEqual(['first title', 'second']);
    expect(events.cwd).toEqual(['/tmp/osc dir']);
  });

  it('reports a running command line once, also when its connection is lost and made again', async () => {
    const commands: unknown[] = [];
    makeHost({
      events: {
        onCommandStart: (_id, line) => commands.push(['start', line]),
        onCommandEnd: (_id, code) => commands.push(['end', code]),
        onLineEnd: (_id, code) => commands.push(['lineEnd', code]),
      },
    });
    const s = host.start(shell());
    const mark = (data: string): string => `\\033]${data}\\007`;
    const start = `${mark(`133;D;0;${s.nonce}`)}${mark('133;A')}${mark(`633;E;make;${s.nonce}`)}${mark('133;C')}`;
    s.input(`printf '${start}'; echo run''ning; read x; printf '${mark(`133;D;3;${s.nonce}`)}'; echo do''ne\r`);
    await waitForLine(s, (l) => l === 'running');
    const before = [['lineEnd', 0], ['start', 'make']];
    expect(commands).toEqual(before);
    const { process: first } = s as unknown as { process: { socket: { destroy(): void } } };
    first.socket.destroy();
    await vi.waitFor(() => {
      const { process: now } = s as unknown as { process: unknown };
      expect(now !== null && now !== first).toBe(true);
    });
    await s.readText();
    expect(commands).toEqual(before);
    s.input('\r');
    await waitForLine(s, (l) => l === 'done');
    expect(commands).toEqual([...before, ['end', 3], ['lineEnd', 3]]);
  });

  it('tells the program in the shell\'s foreground: none when idle, sleep while it runs', async () => {
    const s = makeHost().start(shell());
    s.input(`echo ready\r`);
    await waitForLine(s, (l) => l === 'ready');
    expect(await s.runningProgram()).toBeNull();
    s.input(`sleep 100\r`);
    await vi.waitFor(async () => expect(await s.runningProgram()).toBe('sleep'), { timeout: 10_000, interval: 50 });
    // A background job is not what a close would interrupt.
    s.input('\x03');
    s.input(`echo after-int\r`);
    await waitForLine(s, (l) => l === 'after-int');
    s.input(`sleep 100 &\r`);
    s.input(`echo bg-started\r`);
    await waitForLine(s, (l) => l === 'bg-started');
    expect(await s.runningProgram()).toBeNull();
  });

  it('reports an exec exit code with the exit line in the terminal and the output stream', async () => {
    const s = makeHost().start(exec(`sh -c 'echo before; exit 3'`));
    const chunks: string[] = [];
    s.onOutput((d) => chunks.push(d));
    await s.whenExited();
    await s.readText();
    expect(s.exitCode).toBe(3);
    expect(events.exits).toEqual([[s.id, 3]]);
    expect(await s.readText()).toBe('before\n\n[Session exited (code 3)]');
    expect(chunks.join('')).toContain('[Session exited (code 3)]');
  });

  it('exits with 127 and a message when the exec program is missing', async () => {
    const s = makeHost().start(exec('definitely-not-a-program-x7 --flag'));
    await s.whenExited();
    await s.readText();
    expect(s.exitCode).toBe(127);
    const text = await s.readText();
    expect(text).toContain('mindal: command not found: definitely-not-a-program-x7');
    expect(text).toContain('[Session exited (code 127)]');
  });

  it('starts in the home folder with a notice when the cwd is missing', async () => {
    const missing = join(root, 'gone');
    const s = makeHost().start(exec('pwd', missing));
    await s.whenExited();
    await s.readText();
    expect((await s.readText()).split('\n').slice(0, 2)).toEqual([`Folder ${missing} no longer exists; started in ${homedir()}.`, homedir()]);
    expect(events.cwd).toEqual([homedir()]);
  });

  it('gives sessions the Mindal variables and removes inherited Claude Code, Mindal and Electron ones', async () => {
    const s = makeHost().start(exec('env'));
    await s.whenExited();
    const lines = (await s.readText()).split('\n');
    const env = Object.fromEntries(lines.filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    expect(env).toMatchObject({
      MINDAL_SESSION_ID: s.id,
      MINDAL_WORKSPACE_ID: 'ws_test',
      MINDAL_SOCKET: join(root, 'mindal.sock'),
      MINDAL_BIN: binDir,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LOGIN_PROBE: 'login',
    });
    expect(env.PATH?.split(':')[0]).toBe(binDir);
    for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE']) expect(env[key]).toBeUndefined();
  });

  it('shell sessions get the session variables too', async () => {
    const s = makeHost().start(shell());
    s.input('echo "id=$MINDAL_SESSION_ID cc=${CLAUDECODE:-none} term=$TERM"\r');
    await waitForLine(s, (l) => l === `id=${s.id} cc=none term=xterm-256color`);
  });

  it('resizes the terminal of the program', async () => {
    const s = makeHost().start(shell());
    s.resize(100, 40);
    expect([s.cols, s.rows]).toEqual([100, 40]);
    s.input('stty size\r');
    await waitForLine(s, (l) => l === '40 100');
  });

  it('close kills the process tree and does not report the exit', async () => {
    const s = makeHost().start(exec(`sh -c 'sleep 1000 & echo pid=$!; wait'`));
    const line = await waitForLine(s, (l) => l.startsWith('pid='));
    const pid = Number(line.slice(4));
    expect(() => process.kill(pid, 0)).not.toThrow();
    host.close(s.id);
    await s.whenExited();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
    expect(events.exits).toEqual([]);
  });

  it('close kills a foreground job of an interactive shell that ignores SIGHUP (own process group)', async () => {
    const s = makeHost().start(shell());
    s.input(`sh -c 'trap "" HUP; echo job=$$; while :; do sleep 0.1; done'\r`);
    const line = await waitForLine(s, (l) => l.startsWith('job='));
    const pid = Number(line.slice(4));
    const groups = liveTreeGroups(new Map([[s.pid!, { pgid: s.pid! }]]), parseProcessTable((await readProcessTable())!));
    expect(groups.has(pid)).toBe(true); // job control: the job leads its own group
    host.close(s.id);
    await s.whenExited();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
    expect(events.exits).toEqual([]);
  });

  it('dispose kills a background job that ignores SIGHUP before it resolves', async () => {
    const s = makeHost().start(shell());
    // `nohup`-like: the job ignores SIGHUP and has its own process group (job control).
    s.input(`(trap "" HUP; exec sleep 1000) & echo job=$!\r`);
    const line = await waitForLine(s, (l) => l.startsWith('job='));
    const pid = Number(line.slice(4));
    expect(() => process.kill(pid, 0)).not.toThrow();
    await host.dispose();
    // Signalled before dispose resolved: the reparented job is a zombie until init reaps it, or gone.
    await vi.waitFor(() => expect(['Z', 'gone']).toContain(processState(pid)), { timeout: 5000, interval: 20 });
  });

  it('close escalates to SIGKILL when SIGHUP is ignored', async () => {
    const s = makeHost().start(exec(`sh -c 'trap "" HUP; echo ready; while :; do sleep 0.1; done'`));
    await waitForLine(s, (l) => l === 'ready');
    const started = Date.now();
    host.close(s.id);
    await s.whenExited();
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  });
});

// On every system: the shell is a Node script that does what its lines say.
describe('the process of a session', () => {
  const program = { file: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'host-program.mjs')] };
  const nodeShell = () => ({ shell: program, notice: null });
  const hosts = (): string[] => (existsSync(join(root, 'hosts')) ? readdirSync(join(root, 'hosts')) : []);

  /** A session that got its first input before its program ran, with a child of the program. */
  async function withChild(): Promise<{ s: HostedSession; pids: number[] }> {
    const s = host.start(shell());
    await s.write('child');
    await s.press('enter');
    const child = Number((await waitForLine(s, (line) => /^child=\d+$/.test(line))).slice(6));
    const pids = [s.pid!, child];
    expect(pids.every(isAlive)).toBe(true);
    return { s, pids };
  }

  it('takes input written right after the start, and is gone after a close with everything it started', async () => {
    makeHost({ shellFor: nodeShell });
    const { s, pids } = await withChild();
    expect(await host.close(s.id, { history: true })).toContain('child=');
    await s.whenEnded();
    expect(hosts()).toEqual([]);
    await until('the programs are gone', () => !pids.some(isAlive));
    expect(events.exits).toEqual([]);
  });

  it('is gone after a shutdown with everything it started', async () => {
    makeHost({ shellFor: nodeShell });
    const pids = (await Promise.all([withChild(), withChild(), withChild()])).flatMap((session) => session.pids);
    await host.dispose();
    expect(hosts()).toEqual([]);
    await until('the programs are gone', () => !pids.some(isAlive));
  });

  it('that cannot be started leaves the saved history and the reason', async () => {
    const file = join(root, 'a-file');
    writeFileSync(file, '');
    const backends = {
      'the program is missing': new HostBackend({ dataDir: root, program: join(root, 'missing') }),
      'the data folder cannot be written': new HostBackend({ dataDir: file, program: HOST_PROGRAM }),
    };
    for (const [what, backend] of Object.entries(backends)) {
      const s = makeHost({ backend, shellFor: nodeShell }).start(shell(), { prelude: 'old \x1b[31moutput\x1b[0m\r\n' });
      await s.whenExited();
      const lines = (await s.readText()).split('\n');
      expect(lines[0], what).toBe('old output');
      expect(lines[1], what).toMatch(/^mindal: failed to start .+: .+/);
      expect((await s.screen()).data, what).toContain('\x1b[31moutput');
      expect(await s.history(), what).toBeNull();
    }
  });
});

describe('parseProcessTable', () => {
  it('reads pid, ppid, pgid and the start time', () => {
    const ps = ['    1     0     1 Tue Oct 20 20:14:20 2026    ', '  216 26333   216 Sun Dec  6 00:03:22 2026', 'garbage', ''].join('\n');
    expect(parseProcessTable(ps)).toEqual([
      { pid: 1, ppid: 0, pgid: 1, start: 'Tue Oct 20 20:14:20 2026' },
      { pid: 216, ppid: 26333, pgid: 216, start: 'Sun Dec 6 00:03:22 2026' },
    ]);
  });
});

describe('liveTreeGroups', () => {
  const table = (lines: string[]) => parseProcessTable(lines.join('\n'));
  const sorted = (values: Iterable<number>) => [...values].sort((a, b) => a - b);

  it('remembers the tree and keeps a group only while a remembered process is in it', () => {
    const members = new Map<number, TreeMember>([[10, { pgid: 10 }]]);
    const first = table(['1 0 1 T0', '10 1 10 T1', '11 10 11 T1', '12 11 11 T1', '13 10 10 T1', '20 1 20 T1', '21 12 21 T1']);
    expect(sorted(liveTreeGroups(members, first))).toEqual([10, 11, 21]);
    expect(sorted(members.keys())).toEqual([10, 11, 12, 13, 21]);
    // The root exited: its job 12 was reparented, jobs 13 and 21 are gone with it.
    const second = table(['1 0 1 T0', '12 1 11 T1', '30 12 31 T2']);
    expect(sorted(liveTreeGroups(members, second))).toEqual([11, 31]);
    // Nothing of the tree is left; group IDs 10 and 11 were reused by unrelated processes.
    const third = table(['1 0 1 T0', '10 1 40 T3', '41 1 10 T3', '42 1 11 T3']);
    expect(liveTreeGroups(members, third).size).toBe(0);
  });

  it('does not count a reused PID that leads a group with the same number (start time differs)', () => {
    const members = new Map<number, TreeMember>([[10, { pgid: 10 }]]);
    expect(sorted(liveTreeGroups(members, table(['10 1 10 T1', '11 10 11 T1'])))).toEqual([10, 11]);
    // 10 and 11 exited; unrelated processes got their PIDs and lead their own groups.
    expect(liveTreeGroups(members, table(['10 1 10 T5', '11 1 11 T5', '12 10 12 T5'])).size).toBe(0);
    expect(members.has(12)).toBe(false);
  });

  it('takes the first start time shown for a member without one', () => {
    const members = new Map<number, TreeMember>([[10, { pgid: 10 }]]);
    liveTreeGroups(members, table(['10 1 10 Mon Dec 7 10:00:00 2026']));
    expect(members.get(10)).toEqual({ pgid: 10, start: 'Mon Dec 7 10:00:00 2026' });
  });
});
