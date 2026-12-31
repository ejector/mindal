// Overlays with real programs, on all systems: the codes they end with, a program that is not
// there, their folder and environment, `block` over the agent API, a hook's report from inside, and
// that no quit and no killed Mindal leaves one behind. Then the same through the bundled CLI:
// `mindal overlay open` and `close`, their output and exit codes.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { MindalClient } from '../../src/cli/client';
import { startCore, type Core } from '../../src/core/core';
import { hostedSessions } from '../../src/core/host-files';
import { Overlays } from '../../src/core/overlays';
import type { OverlayEnd, Session } from '../../src/core/protocol';
import { hostBackend, isAlive, until } from '../host-process';
import { endHosts } from '../leftovers';
import { CLI, runProcess, startRunCore, type ProcessResult, type RunCore } from '../run-core-process';
import { claudeEnv, sanitizedEnv } from '../test-env';

const windows = process.platform === 'win32';
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mo-')));
let counter = 0;
let cores: Core[] = [];
let runCore: RunCore | null = null;
const folders: string[] = [];
const clients: MindalClient[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.close();
  for (const core of cores.splice(0)) await core.shutdown();
  await runCore?.stop();
  runCore = null;
  for (const dataDir of folders.splice(0)) if (existsSync(dataDir)) await endHosts(dataDir);
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

function script(name: string, text: string): string {
  const path = join(root, name);
  writeFileSync(path, text);
  return path;
}

/** Says where it runs, and ends with the code that it is given. */
const TELL = script('tell.cjs', `console.log('cwd=' + process.cwd()); console.log('session=' + process.env.MINDAL_SESSION_ID); console.log('run=' + process.env.MINDAL_RUN_ID); process.exitCode = Number(process.argv[2] ?? 0);`);
/** Writes its PID and that of a program it starts, both of which ignore a hangup, and runs on. */
const STAY = script(
  'stay.cjs',
  `const [, , name, isChild] = process.argv;
process.on('SIGHUP', () => {});
if (!isChild) require('child_process').spawn(process.execPath, [__filename, name + '-child', 'yes'], { stdio: 'ignore' });
require('fs').writeFileSync(name + '.pid', String(process.pid));
setInterval(() => {}, 1000);`,
);
/** Says that it runs, goes on until the file that it is given is there, and ends with 127. */
const GO_ON = script(
  'go-on.cjs',
  `const { existsSync } = require('fs');
console.log('running');
const timer = setInterval(() => {
  if (!existsSync(process.argv[2])) return;
  clearInterval(timer);
  console.log('went on');
  process.exitCode = 127;
}, 50);`,
);
/** Reports as Claude Code's hook and status line do, then ends with the first code that is not 0. */
const REPORT = script(
  'report.cjs',
  `const { spawnSync } = require('child_process');
const id = 'aaaaaaaa-1111-4111-8111-111111111111';
const run = (args, json) => spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...args], { input: JSON.stringify(json), stdio: ['pipe', 'inherit', 'inherit'] }).status;
process.exitCode = run(['status', 'set', process.env.MINDAL_SESSION_ID, 'working', '--hook'], { session_id: id })
  || run(['bar', 'report'], { session_id: id, model: { display_name: 'Opus' }, cost: { total_cost_usd: 4.2 } });`,
);

const node = (file: string, ...args: string[]): string => ['node', file, ...args].map((word) => (word === 'node' ? word : `"${word}"`)).join(' ');

async function start(): Promise<Core> {
  const at = join(root, `d${++counter}`);
  const dataDir = join(at, 'data');
  mkdirSync(dataDir, { recursive: true });
  folders.push(dataDir);
  // The process that holds a program sets its own PID for the nested-agent check.
  const { MINDAL_APP_PID: _pid, ...env } = { ...claudeEnv(at), PS1: '$ ', HISTFILE: '' } as Record<string, string>;
  const core = await startCore({
    api: true, backend: hostBackend(dataDir), dataDir, home: at, shellOverride: windows ? 'cmd.exe' : '/bin/bash --noprofile --norc',
    shellEnv: env, loginEnv: env, host: { killGraceMs: 300 },
  });
  cores.push(core);
  return core;
}

async function quit(core: Core, how: 'leave' | 'stop'): Promise<void> {
  cores = cores.filter((other) => other !== core);
  await core.shutdown(how);
}

async function connect(socket: string): Promise<MindalClient> {
  const client = await MindalClient.connect(socket);
  clients.push(client);
  return client;
}

const first = (core: Core): Session => core.model.listSessions()[0]!;
const open = async (core: Core, command: string, more: Record<string, unknown> = {}): Promise<string> =>
  ((await core.dispatch('overlay.open', { session: first(core).id, command, ...more })) as Session).overlay!.id;
const read = (core: Core, id: string): Promise<string> => core.host.get(id)!.readText();
/** Waits until the overlay over the first session waits for a key; its text. */
async function textAtEnd(core: Core): Promise<string> {
  const id = await until('it has ended', () => first(core).overlay?.state === 'exited' && first(core).overlay!.id, 60_000);
  return read(core, id);
}
const isOpen = (core: Core): boolean => first(core).overlay !== null;

/** A program that runs on with another one (`STAY`): its command line, and both PIDs once they run. */
function staying(): { command: string; pids: () => Promise<number[]> } {
  const name = join(root, `p${++counter}`);
  // The file is there, empty, a moment before its text is: 0 is no PID (and always there for `isAlive`).
  const pidOf = (file: string): Promise<number> => until('it runs', () => existsSync(`${file}.pid`) && (Number(readFileSync(`${file}.pid`, 'utf8')) || false), 60_000);
  return { command: node(STAY, name), pids: () => Promise.all([pidOf(name), pidOf(`${name}-child`)]) };
}
/** Waits until the processes are gone; the error says what is still there (a zombie counts), and what the last run-core wrote. */
async function expectGone(pids: number[]): Promise<void> {
  try {
    await until('they are gone', () => pids.every((pid) => !isAlive(pid)));
  } catch (error) {
    const left = pids.filter(isAlive);
    const ps = windows ? null : spawnSync('ps', ['-ww', '-o', 'pid,ppid,pgid,stat,args', '-p', left.join(',')], { encoding: 'utf8' });
    const said = [ps && `ps:\n${ps.stdout}${ps.stderr}`, runCore && `run-core's stderr:\n${runCore.stderr()}`].filter(Boolean);
    throw new Error([`${(error as Error).message}: ${left.join(', ')} of ${pids.join(', ')} still there`, ...said].join('\n'));
  }
}

describe('an overlay with a real program', () => {
  it('runs in the folder that it is given, or in that of its session, and names that session', async () => {
    const core = await start();
    const sub = join(root, 'a folder');
    mkdirSync(sub, { recursive: true });
    await open(core, node(TELL, '3'), { wait: true });
    const { id, cwd } = first(core);
    const text = await textAtEnd(core);
    expect(text).toContain(`cwd=${cwd}\nsession=${id}\n`);
    expect(text).toMatch(/\n\[Program exited \(code 3\)\. Press any key to close\]$/);
    expect(/run=(\w+)/.exec(text)![1]).not.toBe(core.host.get(id)!.runId);
    await open(core, node(TELL), { wait: true, cwd: sub });
    expect(await textAtEnd(core)).toContain(`cwd=${sub}\n`);
  }, 90_000);

  it('answers `block` with the code of a program or a whole command line, and 127 for one that is not there', async () => {
    const core = await start();
    const client = await connect(core.socketPath);
    const end = (command: string): Promise<unknown> => client.call('overlay.open', { session: first(core).id, command, block: true });
    expect(await end(node(TELL, '0'))).toEqual({ exitCode: 0, closed: false });
    expect(await end(node(TELL, '5'))).toEqual({ exitCode: 5, closed: false });
    expect(await end(`cd .. && ${node(TELL, '6')}`)).toEqual({ exitCode: 6, closed: false });
    // A command of the shell itself, of which there is no program.
    expect(await end('exit 7')).toEqual({ exitCode: 7, closed: false });
    expect(await end('nosuchprogram --flag')).toEqual({ exitCode: 127, closed: false });
    expect(isOpen(core)).toBe(false);
  }, 90_000);

  it('keeps the message of a program that is not there', async () => {
    const core = await start();
    await open(core, 'nosuchprogram');
    expect(await textAtEnd(core)).toMatch(/nosuchprogram[^]*\n\[Program exited \(code 127\)\. Press any key to close\]$/);
  }, 60_000);

  it('closes a shell that ends with 127 after the user typed into it', async () => {
    const core = await start();
    const id = await open(core, windows ? 'cmd.exe' : '/bin/bash --noprofile --norc');
    await until('its prompt is there', async () => /[$%#>]\s*$/.test(await read(core, id)), 60_000);
    core.host.get(id)!.input('exit 127\r', true);
    await until('it is closed', () => !isOpen(core));
  }, 90_000);

  it('goes with everything it started when it is closed', async () => {
    const core = await start();
    const { command, pids } = staying();
    await open(core, command);
    const running = await pids();
    await core.dispatch('overlay.close', { session: first(core).id });
    await expectGone(running);
    expect(first(core)).toMatchObject({ overlay: null, state: 'running' });
  }, 90_000);

  it('goes on when who waits for it with `block` leaves', async () => {
    const core = await start();
    const client = await connect(core.socketPath);
    const go = join(root, `go${++counter}`);
    const waits = vi.spyOn(Overlays.prototype, 'openAndWait');
    const lost = expect(client.call('overlay.open', { session: first(core).id, command: node(GO_ON, go), block: true })).rejects.toThrow('connection');
    const id = await until('it is open', () => first(core).overlay?.id);
    await until('it runs', async () => (await read(core, id)).includes('running'), 60_000);
    client.close();
    await lost;
    // The server finds out later that the client has gone.
    await until('the server has let go of the wait', () => waits.mock.calls[0]![1]!.aborted);
    expect(first(core).overlay).toMatchObject({ id, state: 'running' });
    writeFileSync(go, '');
    // With 127 it stays only when nobody waits for it.
    expect(await textAtEnd(core)).toMatch(/running\nwent on\n[^]*\[Program exited \(code 127\)/);
    expect(first(core).overlay!.id).toBe(id);
  }, 90_000);

  it('changes nothing of its session with the reports of an agent that runs in it', async () => {
    const core = await start();
    await open(core, node(REPORT), { wait: true });
    const { id } = first(core);
    expect(await textAtEnd(core)).toContain('[Program exited (code 0)');
    expect(first(core)).toMatchObject({ status: { state: 'idle' }, bar: [] });
    expect(core.model.claudeSessionOf(id)).toBeNull();
    // The same reports of the session's own program do.
    const { command, pids } = staying();
    const own = (await core.dispatch('session.create', { workspace: first(core).workspace, exec: `${node(REPORT)} && ${command}` })) as Session;
    await until('its bar is drawn', () => core.model.getSession(own.id)!.bar.length > 0, 60_000);
    expect(core.model.getSession(own.id)!.status.state).toBe('working');
    expect(core.model.claudeSessionOf(own.id)).toBe('aaaaaaaa-1111-4111-8111-111111111111');
    // The test's end ends only programs that have started.
    await pids();
  }, 120_000);

  it.each(['leave', 'stop'] as const)('ends with Mindal (%s), and who waits for it learns that Mindal quits', async (how) => {
    const core = await start();
    const client = await connect(core.socketPath);
    const { command, pids } = staying();
    const end = client.call('overlay.open', { session: first(core).id, command, block: true });
    const told = expect(end).rejects.toThrow('Mindal is shutting down');
    const running = await pids();
    const { id } = first(core);
    const shell = core.host.get(id)!.pid!;
    await quit(core, how);
    await told;
    await expectGone(running);
    expect(isAlive(shell)).toBe(how === 'leave');
    expect(await hostedSessions(core.dataDir)).toEqual(how === 'leave' ? [id] : []);
  }, 90_000);

  // Windows has no signal that asks a process to end.
  it.each(windows ? (['SIGKILL'] as const) : (['SIGTERM', 'SIGKILL'] as const))('does not outlive a Mindal that got %s for longer than until its next start, which shows no session for it', async (signal) => {
    const at = join(root, `r${++counter}`);
    mkdirSync(at);
    const env = { USERPROFILE: join(at, 'home') };
    runCore = await startRunCore(at, { env });
    folders.push(runCore.dataDir);
    let client = await connect(runCore.socket);
    const sessions = async (): Promise<Session[]> => (await client.call('session.list')) as Session[];
    const [covered] = (await sessions()) as [Session];
    const { command, pids } = staying();
    const end = client.call('overlay.open', { session: covered.id, command, block: true }) as Promise<OverlayEnd>;
    const told = expect(end).rejects.toThrow(signal === 'SIGKILL' ? 'connection' : 'shutting down');
    const running = await pids();
    await runCore.leave(signal);
    await told;
    if (signal === 'SIGKILL') expect(running.map(isAlive)).toEqual([true, true]);
    else await expectGone(running);

    runCore = await startRunCore(at, { env });
    client = await connect(runCore.socket);
    await expectGone(running);
    expect((await sessions()).map((s) => [s.id, s.overlay])).toEqual([[covered.id, null]]);
    const { dataDir } = runCore;
    await until('its files are gone', async () => (await hostedSessions(dataDir)).every((id) => id.startsWith('s_')));
  }, 120_000);
});

describe('mindal overlay', () => {
  /** What the CLI needs to find the Mindal of a data folder. */
  const envFor = (dataDir: string): Record<string, string> => ({ ...sanitizedEnv(), MINDAL_DATA_DIR: dataDir });
  const cli = (dataDir: string, args: string[], cwd = root): Promise<ProcessResult> =>
    runProcess(process.execPath, [CLI, 'overlay', ...args], envFor(dataDir), cwd);
  const errorOf = ({ stdout }: ProcessResult): unknown => (JSON.parse(stdout) as { error: unknown }).error;
  const message = (text: string): unknown => expect.stringMatching(new RegExp(`^mindal: ${text}`));

  it('opens an overlay and prints its ID, refuses a second one over a running program, and closes it', async () => {
    const core = await start();
    const { id } = first(core);
    const { command, pids } = staying();
    const opened = await cli(core.dataDir, ['open', id, command]);
    expect(opened).toEqual({ code: 0, stdout: `${first(core).overlay!.id}\n`, stderr: '' });
    expect(first(core).overlay).toMatchObject({ command, wait: false, state: 'running' });
    const running = await pids();

    // By its name, too.
    expect(await cli(core.dataDir, ['open', 'shell', node(TELL), '--workspace', 'default'])).toEqual({
      code: 1, stdout: '', stderr: message(`Session ${id} has an overlay already: node `),
    });
    const refused = await cli(core.dataDir, ['open', id, node(TELL), '--block', '--json']);
    expect(refused).toMatchObject({ code: 1, stderr: '' });
    expect(errorOf(refused)).toMatchObject({ code: 'busy' });
    const listed = await runProcess(process.execPath, [CLI, 'session', 'list', '--json'], envFor(core.dataDir));
    expect((JSON.parse(listed.stdout) as Session[]).map((s) => s.overlay)).toEqual([first(core).overlay]);

    expect(await cli(core.dataDir, ['close', id])).toEqual({ code: 0, stdout: '', stderr: '' });
    await expectGone(running);
    expect(first(core)).toMatchObject({ overlay: null, state: 'running' });
    // There is none any more.
    expect(await cli(core.dataDir, ['close', 'shell', '--workspace', 'default', '--json'])).toEqual({ code: 0, stdout: 'null\n', stderr: '' });
  }, 120_000);

  it("runs in the session's folder or in that of --cwd, and one that waits for a key gives way to the next", async () => {
    const core = await start();
    const { id, cwd } = first(core);
    const sub = join(root, 'own dir');
    mkdirSync(sub, { recursive: true });
    const opened = await cli(core.dataDir, ['open', id, node(TELL, '3'), '--wait', '--json'], sub);
    expect(opened.code).toBe(0);
    expect(JSON.parse(opened.stdout)).toMatchObject({ id, overlay: { wait: true, command: node(TELL, '3') } });
    const text = await textAtEnd(core);
    expect(text).toContain(`cwd=${cwd}\nsession=${id}\n`);
    expect(text).toContain('[Program exited (code 3). Press any key to close]');
    const before = first(core).overlay!.id;
    // A relative folder counts from that of the CLI.
    expect((await cli(core.dataDir, ['open', id, node(TELL), '--wait', '--cwd', 'own dir'])).code).toBe(0);
    expect(first(core).overlay!.id).not.toBe(before);
    expect(await textAtEnd(core)).toContain(`cwd=${sub}\n`);
  }, 120_000);

  it('exits with the code of the program with --block, and prints nothing of it', async () => {
    const core = await start();
    const { id } = first(core);
    for (const code of [0, 5]) expect(await cli(core.dataDir, ['open', id, node(TELL, String(code)), '--block'])).toEqual({ code, stdout: '', stderr: '' });
    expect(await cli(core.dataDir, ['open', id, node(TELL, '3'), '--block', '--json'])).toEqual({ code: 3, stdout: '{"exitCode":3,"closed":false}\n', stderr: '' });
    expect(await cli(core.dataDir, ['open', id, 'nosuchprogram --flag', '--block'])).toEqual({ code: 127, stdout: '', stderr: '' });
    expect(isOpen(core)).toBe(false);
  }, 180_000);

  it('tells its own errors from the codes of the program', async () => {
    const core = await start();
    const { id } = first(core);
    expect(await cli(core.dataDir, ['open', id, node(TELL), '--wait', '--block'])).toMatchObject({ code: 2, stdout: '', stderr: message('Give either --wait or --block, not both\\n') });
    expect(await cli(core.dataDir, ['open', 's_zzzz', node(TELL, '3'), '--block'])).toMatchObject({ code: 3, stdout: '', stderr: message('') });
    const unknown = await cli(core.dataDir, ['open', 's_zzzz', node(TELL, '3'), '--block', '--json']);
    expect(unknown).toMatchObject({ code: 3, stderr: '' });
    expect(errorOf(unknown)).toMatchObject({ code: 'not_found' });
    expect((await cli(core.dataDir, ['close', 's_zzzz'])).code).toBe(3);
    expect(isOpen(core)).toBe(false);
  }, 120_000);

  it.each(['the overlay', 'its session'])('says with --block that %s was closed before the program ended', async (what) => {
    const core = await start();
    const { id } = (await core.dispatch('session.create', { workspace: 'default' })) as Session;
    // Closed only once its programs run: one that is just starting could outlive the close.
    const close = async (pids: () => Promise<number[]>): Promise<void> => {
      await until('it is open', () => core.model.getSession(id)?.overlay);
      const running = await pids();
      await core.dispatch(what === 'the overlay' ? 'overlay.close' : 'session.close', { session: id });
      await expectGone(running);
    };
    const { command, pids } = staying();
    const text = cli(core.dataDir, ['open', id, command, '--block']);
    await close(pids);
    expect(await text).toEqual({ code: 1, stdout: '', stderr: 'mindal: The overlay was closed before its program ended\n' });
    if (what === 'the overlay') {
      const next = staying();
      const json = cli(core.dataDir, ['open', id, next.command, '--block', '--json']);
      await close(next.pids);
      expect(await json).toEqual({ code: 1, stdout: '{"exitCode":null,"closed":true}\n', stderr: '' });
    }
  }, 120_000);

  it.each(['leave', 'stop'] as const)('exits with 4 when Mindal quits (%s) during --block', async (how) => {
    const core = await start();
    const { command, pids } = staying();
    const end = cli(core.dataDir, ['open', first(core).id, command, '--block']);
    await pids();
    await quit(core, how);
    expect(await end).toEqual({ code: 4, stdout: '', stderr: message('Mindal is not running') });
  }, 120_000);

  it('exits with 4 when Mindal is killed during --block', async () => {
    const at = join(root, `r${++counter}`);
    mkdirSync(at);
    const env = { USERPROFILE: join(at, 'home') };
    runCore = await startRunCore(at, { env });
    folders.push(runCore.dataDir);
    const listed = await runCore.cli(['session', 'list', '--json']);
    const { command, pids } = staying();
    const end = cli(runCore.dataDir, ['open', (JSON.parse(listed.stdout) as Session[])[0]!.id, command, '--block', '--json']);
    const running = await pids();
    await runCore.leave('SIGKILL');
    const result = await end;
    expect(result).toMatchObject({ code: 4, stderr: '' });
    expect(errorOf(result)).toMatchObject({ code: 'not_running' });
    runCore = await startRunCore(at, { env });
    await expectGone(running);
  }, 120_000);

  it('leaves the overlay open when it is interrupted during --block', async () => {
    const core = await start();
    const { command, pids } = staying();
    const waits = vi.spyOn(Overlays.prototype, 'openAndWait');
    const child = spawn(process.execPath, [CLI, 'overlay', 'open', first(core).id, command, '--block'], { env: envFor(core.dataDir), stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const running = await pids();
    child.kill('SIGINT');
    await exited;
    await until('the server has let go of the wait', () => waits.mock.calls[0]![1]!.aborted);
    expect(first(core).overlay).toMatchObject({ command, state: 'running' });
    expect(running.map(isAlive)).toEqual([true, true]);
  }, 90_000);
});
