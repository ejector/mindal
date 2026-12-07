// SessionHost against real node-pty with a clean bash (`--noprofile --norc`).
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { descendantGroups, liveTreeGroups, NodePtyBackend, parseProcessTable, readProcessTable } from '../../src/core/pty-backend';
import { SessionHost, type HostedSession, type SessionSpec } from '../../src/core/session-host';
import { sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
const root = mkdtempSync(join(tmpdir(), 'mindal-host-'));
const binDir = join(root, 'bin');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const events = { cwd: [] as string[], titles: [] as string[], exits: [] as Array<[string, number]> };
let host: SessionHost;

function makeHost(): SessionHost {
  events.cwd = [];
  events.titles = [];
  events.exits = [];
  const leaked = { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', MINDAL_SOCKET: '/parent.sock', ELECTRON_RUN_AS_NODE: '1' };
  host = new SessionHost({
    backend: new NodePtyBackend(),
    shell: { file: '/bin/bash', args: ['--noprofile', '--norc'] },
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
  });
  return host;
}

afterEach(async () => {
  await host?.dispose();
});

let counter = 0;
const shell = (cwd = root): SessionSpec => ({ id: `s_sh${++counter}`, workspace: 'ws_test', cwd, mode: 'shell', exec: null });
const exec = (command: string, cwd = root): SessionSpec => ({ id: `s_ex${++counter}`, workspace: 'ws_test', cwd, mode: 'exec', exec: command });

async function waitForLine(s: HostedSession, predicate: (line: string) => boolean, timeout = 10_000): Promise<string> {
  return vi.waitFor(
    async () => {
      await s.flush();
      const line = s.readText().find(predicate);
      if (line === undefined) throw new Error(`no matching line in:\n${s.readText().join('\n')}`);
      return line;
    },
    { timeout, interval: 25 },
  );
}

describe.runIf(posix)('SessionHost (real node-pty)', () => {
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

  it('reports an exec exit code with the exit line in the terminal and the output stream', async () => {
    const s = makeHost().start(exec(`sh -c 'echo before; exit 3'`));
    const chunks: string[] = [];
    s.onOutput((d) => chunks.push(d));
    await s.whenExited();
    await s.flush();
    expect(s.exitCode).toBe(3);
    expect(events.exits).toEqual([[s.id, 3]]);
    expect(s.readText()).toEqual(['before', '', '[Session exited (code 3)]']);
    expect(chunks.join('')).toContain('[Session exited (code 3)]');
  });

  it('exits with 127 and a message when the exec program is missing', async () => {
    const s = makeHost().start(exec('definitely-not-a-program-x7 --flag'));
    await s.whenExited();
    await s.flush();
    expect(s.exitCode).toBe(127);
    const text = s.readText();
    expect(text).toContain('mindal: command not found: definitely-not-a-program-x7');
    expect(text).toContain('[Session exited (code 127)]');
  });

  it('starts in the home folder with a notice when the cwd is missing', async () => {
    const missing = join(root, 'gone');
    const s = makeHost().start(exec('pwd', missing));
    await s.whenExited();
    await s.flush();
    expect(s.readText().slice(0, 2)).toEqual([`Folder ${missing} no longer exists; started in ${homedir()}.`, homedir()]);
    expect(events.cwd).toEqual([homedir()]);
  });

  it('gives sessions the Mindal variables and removes inherited Claude Code, Mindal and Electron ones', async () => {
    const s = makeHost().start(exec('env'));
    await s.whenExited();
    await s.flush();
    const lines = s.readText();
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

  it('resizes the PTY and the headless terminal', async () => {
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
    const groups = descendantGroups(s.pid!, (await readProcessTable())!);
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
    // Signalled before dispose resolved; the reparented job is reaped by init shortly after.
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 400, interval: 10 });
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

describe('descendantGroups', () => {
  it('collects the process groups of all descendants from ps output', () => {
    const ps = ['  1     0     1', ' 10     1    10', ' 11    10    11', ' 12    11    11', ' 13    10    10', ' 20     1    20', ' 21    12    21', ''].join('\n');
    expect([...descendantGroups(10, ps)].sort((a, b) => a - b)).toEqual([10, 11, 21]);
    expect(descendantGroups(99, ps).size).toBe(0);
  });
});

describe('liveTreeGroups', () => {
  it('remembers the tree and keeps a group only while a remembered process is in it', () => {
    const members = new Map([[10, 10]]);
    const first = parseProcessTable(['  1     0     1', ' 10     1    10', ' 11    10    11', ' 12    11    11', ' 13    10    10', ' 20     1    20'].join('\n'));
    expect([...liveTreeGroups(members, first)].sort((a, b) => a - b)).toEqual([10, 11]);
    expect([...members.keys()].sort((a, b) => a - b)).toEqual([10, 11, 12, 13]);
    // The root exited: its job 12 was reparented, job 13 is gone with it.
    const second = parseProcessTable(['  1     0     1', ' 12     1    11', ' 30    12    31'].join('\n'));
    expect([...liveTreeGroups(members, second)].sort((a, b) => a - b)).toEqual([11, 31]);
    // Nothing of the tree is left; group IDs 10 and 11 were reused by unrelated processes.
    const third = parseProcessTable(['  1     0     1', ' 10     1    40', ' 41     1    10', ' 42     1    11'].join('\n'));
    expect(liveTreeGroups(members, third).size).toBe(0);
  });
});
