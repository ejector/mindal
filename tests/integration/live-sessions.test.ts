// Programs that go on after Mindal is gone, with real processes: a run-core is killed or gets a
// signal, and the next one on its data folder takes its sessions on.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { hookCommand } from '../../src/cli/setup-claude';
import { startCore, type Core } from '../../src/core/core';
import type { SavedSession } from '../../src/core/model';
import type { Session } from '../../src/core/protocol';
import { hostBackend, parsePid, until } from '../host-process';
import { removeFolder, TestProcesses } from '../processes';
import { RUN_CORE, runProcess, startRunCore, type RunCore } from '../run-core-process';
import { claudeEnv, homeEnv } from '../test-env';

const posix = process.platform !== 'win32';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ml-')));
let counter = 0;
let core: RunCore | null = null;
const processes = new TestProcesses();

afterEach(async () => {
  await core?.stop();
  core = null;
  await processes.endAll();
});
afterAll(() => removeFolder(root));

function newRoot(): string {
  const dir = join(root, `r${++counter}`);
  mkdirSync(dir);
  return dir;
}

async function cli(...args: string[]): Promise<string> {
  const result = await core!.cli(args);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout;
}

const sessions = async (): Promise<Session[]> => JSON.parse(await cli('session', 'list', '--json')) as Session[];
const get = async (id: string): Promise<Session> => (await sessions()).find((s) => s.id === id)!;
const read = (id: string): Promise<string> => cli('session', 'read', id);

/** What `state.json` says of a session. */
const stateOf = (id: string): SavedSession | undefined =>
  (JSON.parse(readFileSync(join(core!.dataDir, 'state.json'), 'utf8')) as { sessions: SavedSession[] }).sessions.find((s) => s.id === id);

/** Runs a line in a shell session. Enter is a press: in a pasted text a newline runs nothing. */
async function runLine(id: string, line: string): Promise<void> {
  await cli('session', 'write', id, line);
  await cli('session', 'press', id, 'enter');
}

/** A value that a shell session's environment holds. */
async function valueOf(id: string, name: string): Promise<string> {
  await runLine(id, `echo "${name}=[$${name}]"`);
  return until(`${name} is shown`, async () => new RegExp(`^${name}=\\[(.*)\\]$`, 'm').exec(await read(id))?.[1]);
}

/** The numbers that a counter printed. */
const ticks = (text: string): number[] => [...text.matchAll(/^tick (\d+)$/gm)].map((match) => Number(match[1]));
const COUNT = "sh -c 'n=0; while :; do n=$((n+1)); echo tick $n; sleep 0.05; done'";

describe.runIf(posix)('sessions of a Mindal that is gone', () => {
  it.each(['SIGKILL', 'SIGTERM'] as const)('go on after %s: output, status, reports of their agents, and an exit meanwhile', async (signal) => {
    const at = newRoot();
    core = await startRunCore(at);
    const [shell] = (await sessions()) as [Session];
    const counting = JSON.parse(await cli('session', 'new', '--workspace', 'default', '--name', 'counting', '--exec', COUNT, '--json')) as Session;
    const flag = join(at, 'go');
    const ending = JSON.parse(await cli('session', 'new', '--workspace', 'default', '--exec', `sh -c 'while [ ! -e ${flag} ]; do sleep 0.05; done; echo last words; exit 7'`, '--json')) as Session;
    const runId = await valueOf(shell.id, 'MINDAL_RUN_ID');
    await cli('status', 'set', shell.id, 'done', '--msg', 'all green');
    await until('it counts', async () => ticks(await read(counting.id)).length > 5);
    const before = ticks(await read(counting.id)).length;
    // Also what is saved with a delay.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await core.leave(signal);
    writeFileSync(flag, '');
    await new Promise((resolve) => setTimeout(resolve, 500));

    core = await startRunCore(at);
    expect((await sessions()).map((s) => [s.id, s.state, s.exitCode])).toEqual([[shell.id, 'running', null], [counting.id, 'running', null], [ending.id, 'exited', 7]]);
    // Reported before the restart, waited for after it.
    expect(await cli('session', 'wait', shell.id, '--status', 'done', '--timeout', '1')).toContain('done');
    expect((await get(shell.id)).status).toMatchObject({ state: 'done', msg: 'all green' });
    const numbers = ticks(await read(counting.id));
    expect(numbers.length).toBeGreaterThan(before + 5);
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
    expect((await read(ending.id)).trimEnd()).toBe('last words\n\n[Session exited (code 7)]');
    for (const { id } of [shell, counting, ending]) expect(await read(id)).not.toContain('──');
    // The agent in it still reports through its hook, one of another program does not.
    const env = (id: string) => claudeEnv(join(at, `c${++counter}`), { MINDAL_SOCKET: core!.socket, MINDAL_SESSION_ID: shell.id, MINDAL_RUN_ID: id });
    const hook = (id: string) => runProcess('/bin/sh', ['-c', hookCommand(core!.shim, 'working')], env(id), at, '{"session_id":"x"}');
    expect(await hook('0123456789abcdef')).toMatchObject({ code: 0 });
    expect((await get(shell.id)).status.state).toBe('done');
    expect(await hook(runId)).toMatchObject({ code: 0 });
    expect((await get(shell.id)).status.state).toBe('working');
    expect(await valueOf(shell.id, 'HOME')).toBe(core.home);
  }, 60_000);

  it('are restored each on its own when their process died with Mindal', async () => {
    const at = newRoot();
    core = await startRunCore(at);
    const [shell] = (await sessions()) as [Session];
    const other = JSON.parse(await cli('session', 'new', '--workspace', 'default', '--json')) as Session;
    // The process that holds the session, and its shell.
    const pid = processes.note(parsePid(await valueOf(other.id, 'MINDAL_APP_PID')), { commandLine: other.id });
    await runLine(other.id, 'echo P=$$');
    const shellPid = processes.note(Number(await until('its PID is shown', async () => /^P=(\d+)$/m.exec(await read(other.id))?.[1])), { parent: pid });
    await until('it is saved', async () => (await runProcess('/usr/bin/grep', ['-c', other.id, join(core!.dataDir, 'state.json')], core!.env)).code === 0);
    await core.leave('SIGKILL');
    processes.signal(pid, 'SIGKILL');
    await processes.untilEnded([pid]);
    core = await startRunCore(at);
    expect(await until('it has a new shell', async () => { const text = await read(other.id); return text.includes('── restarted') && text; })).toMatch(/── restarted · /);
    expect(await read(shell.id)).not.toContain('──');
    expect((await sessions()).map((s) => s.state)).toEqual(['running', 'running']);
    await processes.untilEnded([shellPid]);
  }, 60_000);

  it('get the line of the last run typed once, also when Mindal is killed before their first prompt', async () => {
    const at = newRoot();
    mkdirSync(join(at, 'data'));
    mkdirSync(join(at, 'home'));
    // A shell that shows no prompt while there is a file.
    const hold = join(at, 'hold');
    for (const file of ['.bash_profile', '.bashrc']) writeFileSync(join(at, 'home', file), `while [ -e '${hold}' ]; do sleep 0.05; done\nPS1='$ '\n`);
    writeFileSync(join(at, 'data', 'settings.yaml'), 'restore:\n  enabled: true\n  commands: [sleep]\nterminal:\n  shell: /bin/bash\n');
    core = await startRunCore(at);
    const [shell] = (await sessions()) as [Session];
    await runLine(shell.id, 'sleep 987');
    await until('the line is saved', () => stateOf(shell.id)?.restoreLine?.line === 'sleep 987');
    await core.stop();
    writeFileSync(hold, '');
    core = await startRunCore(at);
    await until('it has a new shell', async () => (await read(shell.id)).includes('── restarted'));
    await core.leave('SIGKILL');
    core = await startRunCore(at);
    rmSync(hold);
    /** How often the line stands under the last separator. */
    const typed = async (): Promise<number> => (await read(shell.id)).split('── restarted').at(-1)!.split('sleep 987').length - 1;
    await until('it is typed', async () => (await typed()) > 0);
    await until('the shell says that it runs', () => stateOf(shell.id)?.restoreLine?.line === 'sleep 987');
    await core.leave('SIGKILL');
    core = await startRunCore(at);
    expect([(await get(shell.id)).state, stateOf(shell.id)?.restoreLine?.line]).toEqual(['running', 'sleep 987']);
    // At the next prompt the line would be typed before what comes now.
    await cli('session', 'press', shell.id, 'ctrl+c');
    await until('the line has ended', () => stateOf(shell.id)?.restoreLine === undefined);
    await runLine(shell.id, 'echo "marker=$((40 + 2))"');
    await until('the next line has run', async () => /^marker=42$/m.test(await read(shell.id)));
    expect(await typed()).toBe(1);
  }, 60_000);

  it('are where they were made, and do not come back closed, when Mindal is killed right after that', async () => {
    const at = newRoot();
    core = await startRunCore(at);
    const [shell] = (await sessions()) as [Session];
    await cli('workspace', 'new', 'other', '--cwd', at);
    const made = JSON.parse(await cli('session', 'new', '--workspace', 'other', '--json')) as Session;
    await cli('session', 'close', shell.id);
    await core.leave('SIGKILL');
    core = await startRunCore(at);
    expect((await sessions()).map((s) => [s.id, s.workspace, s.state])).toEqual([[made.id, made.workspace, 'running']]);
  }, 60_000);

  it('are let alone while their process does not answer, and go on when it does', async () => {
    const at = newRoot();
    core = await startRunCore(at);
    const [shell] = (await sessions()) as [Session];
    const pid = processes.note(parsePid(await valueOf(shell.id, 'MINDAL_APP_PID')), { commandLine: shell.id });
    processes.signal(pid, 'SIGSTOP');
    try {
      await core.leave('SIGKILL');
      core = await startRunCore(at);
      await until('it is given up', async () => (await get(shell.id)).state === 'exited');
      expect(await read(shell.id)).toContain('its process does not answer. Its program may still be running');
      expect(stateOf(shell.id)?.state).toBe('running');
      await core.leave();
      expect([processes.isAlive(pid), stateOf(shell.id)?.state]).toEqual([true, 'running']);
    } finally {
      processes.signal(pid, 'SIGCONT');
    }
    core = await startRunCore(at);
    expect((await get(shell.id)).state).toBe('running');
    expect(await valueOf(shell.id, 'MINDAL_APP_PID')).toBe(String(pid));
  }, 60_000);

  /** A line that a session's shell runs, and the process of it and of the session's host, noted. */
  const runs = async (id: string): Promise<{ program: number; host: number }> => {
    const host = processes.note(parsePid(await valueOf(id, 'MINDAL_APP_PID')), { commandLine: id });
    await runLine(id, "sh -c 'echo program=$$.; while :; do sleep 0.1; done'");
    const program = await until('the program runs', async () => /^program=(\d+)\.$/m.exec(await read(id))?.[1]);
    return { program: processes.note(parsePid(program), { commandLine: 'sleep 0.1' }), host };
  };

  it.each(['closed', 'closed and reopened'])('are ended by the next start when they were %s while their process did not answer', async (how) => {
    const at = newRoot();
    core = await startRunCore(at);
    const [shell] = (await sessions()) as [Session];
    const { id } = JSON.parse(await cli('session', 'new', '--workspace', 'default', '--json')) as Session;
    const { program, host } = await runs(id);
    await core.leave();
    processes.signal(host, 'SIGSTOP');
    try {
      core = await startRunCore(at);
      await cli('session', 'close', id);
      if (how !== 'closed') await cli('session', 'reopen', id);
      await core.leave('SIGKILL');
      expect([processes.isAlive(program), processes.isAlive(host)]).toEqual([true, true]);
    } finally {
      processes.signal(host, 'SIGCONT');
    }
    core = await startRunCore(at);
    expect((await sessions()).map((s) => s.id)).toEqual(how === 'closed' ? [shell.id] : [shell.id, id]);
    await processes.untilEnded([program, host]);
    if (how === 'closed') return;
    // What was reopened is a new shell, below the history with the old one's number.
    await runLine(id, 'echo "anew=[$MINDAL_APP_PID]"');
    expect(await until('the new shell answers', async () => /^anew=\[(\d+)\]$/m.exec(await read(id))?.[1])).not.toBe(String(host));
  }, 60_000);

  it('go on when they were reopened and nothing could be saved after that', async () => {
    const at = newRoot();
    core = await startRunCore(at);
    const [shell] = (await sessions()) as [Session];
    const { id } = JSON.parse(await cli('session', 'new', '--workspace', 'default', '--json')) as Session;
    await cli('session', 'close', id);
    // The first process that starts makes it; later nobody can.
    await until('the folder for the processes is there', () => existsSync(join(core!.dataDir, 'hosts')));
    chmodSync(core.dataDir, 0o500);
    let running: { program: number; host: number };
    try {
      await cli('session', 'reopen', id);
      running = await runs(id);
      await core.leave('SIGKILL');
    } finally {
      chmodSync(core.dataDir, 0o700);
    }
    expect(stateOf(id)).toBeUndefined();
    core = await startRunCore(at);
    expect((await sessions()).map((s) => [s.id, s.state])).toEqual([[shell.id, 'running'], [id, 'running']]);
    expect([processes.isAlive(running.program), processes.isAlive(running.host)]).toEqual([true, true]);
    expect(await read(id)).toContain('program=');
  }, 60_000);

  it('are not taken by a second Mindal while the first one lives', async () => {
    const at = newRoot();
    core = await startRunCore(at);
    const [shell] = (await sessions()) as [Session];
    const env = { ...core.env, MINDAL_TEST_SHELL: '/bin/bash --noprofile --norc' };
    const second = await runProcess(process.execPath, [RUN_CORE], env, at);
    expect(second.code).toBe(1);
    expect(second.stderr).toMatch(/already running/);
    expect(await valueOf(shell.id, 'HOME')).toBe(core.home);
  }, 60_000);
});

describe('two cores that take the same sessions', () => {
  it('do not go on doing so: one gives up, and the program lives on in the other', async () => {
    const at = newRoot();
    const dataDir = join(at, 'data');
    const start = (): Promise<Core> =>
      startCore({
        backend: hostBackend(dataDir), dataDir, home: at, shellOverride: posix ? '/bin/bash --noprofile --norc' : 'cmd.exe',
        shellEnv: homeEnv(at), loginEnv: homeEnv(at), host: { killGraceMs: 300 },
      });
    const first = await start();
    const { id } = first.model.listSessions()[0]!;
    await first.host.get(id)!.whenSpawned();
    // The shell has started when it answers.
    await vi.waitFor(async () => expect((await first.host.get(id)!.readText()).trim()).not.toBe(''), { timeout: 15_000 });
    first.persistence.saveNow();
    const second = await start();
    const states = (): string[] => [first, second].map((c) => c.host.get(id)!.state).sort();
    try {
      await until('one gave up', () => states()[0] === 'exited');
      expect(states()).toEqual(['exited', 'running']);
      const [loser, winner] = first.host.get(id)!.state === 'exited' ? [first, second] : [second, first];
      expect(await loser!.host.get(id)!.readText()).toContain('another Mindal may have taken the session over');
      expect(loser!.model.getSession(id)).toMatchObject({ state: 'exited', exitCode: null });
      await loser!.shutdown();
      const hosted = winner!.host.get(id)!;
      await hosted.write('echo it-lives');
      await hosted.press('enter');
      await until('it answers', async () => (await hosted.readText()).match(/^it-lives/m));
    } finally {
      await first.shutdown();
      await second.shutdown();
    }
  }, 60_000);
});
