// Reports of agents while Mindal is closed, the whole way: the `mindal` shims, `mindal-host keep`
// and the next start of Mindal, with real processes. On POSIX the hook commands are those that
// `mindal setup claude` and `mindal setup codex` install, run as the agents run them.
import { execFileSync, spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hookCommand, statusLineCommand } from '../../src/cli/setup-claude';
import { setupCodex } from '../../src/cli/setup-codex';
import { atomicWriteAsync } from '../../src/core/atomic-write';
import { barText } from '../../src/core/bar';
import { writeCliShim } from '../../src/core/cli-shim';
import { startCore, type Core } from '../../src/core/core';
import type { Session } from '../../src/core/protocol';
import { programForShim } from '../../src/core/session-backend';
import { gitBashPath, shQuote } from '../../src/core/shell';
import { hostBackend, until, wait } from '../host-process';
import { endHosts } from '../leftovers';
import { removeFolder } from '../processes';
import { CLI, runProcess, startRunCore, type ProcessResult, type RunCore } from '../run-core-process';
import { claudeEnv, homeEnv } from '../test-env';

const windows = process.platform === 'win32';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mk-')));
const SILENT: ProcessResult = { code: 0, stdout: '', stderr: '' };
const CLOSED = { code: 4, stdout: '' };
/** What a program printed and how it ended is as expected; a failure shows all of it. */
const expectResult = (result: ProcessResult, expected: object, name = ''): void =>
  expect(result, `${name} ended with ${JSON.stringify(result)}`).toMatchObject(expected);
const UUID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
const SECRET = 'sk-ant-made-up-0123456789';
let counter = 0;

function newRoot(): string {
  const dir = join(root, `r${++counter}`);
  mkdirSync(dir);
  return dir;
}

/** Every file below a folder. */
const filesIn = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
const reportFolders = (dataDir: string): string[] => readdirSync(join(dataDir, 'hosts')).filter((name) => name.endsWith('.reports'));

afterAll(() => removeFolder(root));

/** A program that runs with this input: a string, or `open`: it never ends. */
function run(command: string, args: string[], env: Record<string, string>, input: string | 'open', options: SpawnOptionsWithoutStdio = {}): Promise<ProcessResult & { ms: number }> {
  return new Promise((resolve, reject) => {
    const began = Date.now();
    const child = spawn(command, args, { ...options, env, windowsHide: true });
    child.stdin.on('error', () => {});
    if (input !== 'open') child.stdin.end(input);
    const result = { code: null as number | null, stdout: '', stderr: '' };
    child.stdout.on('data', (data: Buffer) => (result.stdout += data.toString()));
    child.stderr.on('data', (data: Buffer) => (result.stderr += data.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ ...result, code, ms: Date.now() - began }));
  });
}

const gitBash = windows ? gitBashPath(process.env, () => null, existsSync) : null;

/** A shell that runs a line, and how a shim is named in it. */
interface ShimShell {
  run: (line: string, env: Record<string, string>, input?: string, cwd?: string) => Promise<ProcessResult>;
  extension: string;
  quote: (text: string) => string;
  separator: string;
}

const posixShell = (file: string): ShimShell => ({
  run: (line, env, input = '', cwd) => run(file, ['-c', line], env, input, { cwd }),
  extension: '',
  quote: shQuote,
  separator: '/',
});
const cmdExe: ShimShell = {
  run: (line, env, input = '', cwd) => run('cmd.exe', ['/d', '/s', '/c', `"${line}"`], env, input, { cwd, windowsVerbatimArguments: true }),
  extension: '.cmd',
  // As Node and PowerShell 7 write an argument.
  quote: (text) => `"${text.replace(/"/g, '\\"')}"`,
  separator: '\\',
};

/** The shims of this system. */
const shims: Array<[name: string, shell: ShimShell]> = windows
  ? [['mindal.cmd', cmdExe], ...(gitBash === null ? [] : [['mindal in Git Bash', posixShell(gitBash)] as [string, ShimShell]])]
  : [['mindal', posixShell('/bin/sh')]];

describe.each(shims)('a report through %s', (_name, shell) => {
  let at = '';
  let dataDir = '';
  let core: Core | null = null;
  let shim = '';

  beforeEach(() => {
    // cmd.exe reads a batch file in another code page than the one it was written in.
    at = join(root, `dät a ${++counter}`);
    dataDir = join(at, 'data');
  });

  const start = async (): Promise<Core> => {
    mkdirSync(dataDir, { recursive: true });
    const backend = hostBackend(dataDir);
    return (core = await startCore({
      backend, dataDir, home: at, api: true, shellOverride: windows ? 'cmd.exe' : '/bin/bash --noprofile --norc',
      shellEnv: homeEnv(at), loginEnv: homeEnv(at), host: { killGraceMs: 300 },
      beforeStart: async () => {
        shim = await writeCliShim({ binDir: join(dataDir, 'bin'), dataDir, runtime: process.execPath, script: CLI, host: await programForShim(backend) });
      },
    }));
  };
  const leave = async (): Promise<void> => {
    await core?.shutdown('leave');
    core = null;
  };
  afterEach(async () => {
    await leave();
    await endHosts(dataDir);
    await removeFolder(at);
  });

  /** Starts Mindal; the ID of its session, and the environment of a program in it. */
  const open = async (): Promise<{ id: string; env: Record<string, string> }> => {
    await start();
    const [{ id }] = core!.model.listSessions() as [Session];
    await core!.host.get(id)!.whenSpawned();
    return { id, env: claudeEnv(join(at, 'c'), { MINDAL_SESSION_ID: id, MINDAL_RUN_ID: core!.host.get(id)!.runId, MINDAL_SOCKET: core!.socketPath, ANTHROPIC_API_KEY: SECRET }) };
  };
  const keptMessages = (id: string): string[] => {
    const folder = join(dataDir, 'hosts', `${id}.reports`);
    return readdirSync(folder).sort().map((name) => (JSON.parse(readFileSync(join(folder, name), 'utf8')) as { msg: string }).msg);
  };

  it('goes to Mindal while it is open, and is kept for its next start while it is closed', async () => {
    const { id, env } = await open();
    const send = (line: string, input?: string): Promise<ProcessResult> => shell.run(`"${shim}${shell.extension}" ${line}`, env, input);
    const status = (): object => {
      const { state, msg } = core!.model.getSession(id)!.status;
      return { state, msg };
    };
    const line = (cost: number): string => JSON.stringify({ session_id: UUID, cost: { total_cost_usd: cost }, workspace: { current_dir: SECRET } });
    const bar = (): string => barText(core!.model.getSession(id)!.bar, Date.now() / 1000);

    expectResult(await send(`status set ${id} working --msg "a > b & c"`), SILENT);
    expect(status()).toEqual({ state: 'working', msg: 'a > b & c' });
    expectResult(await send('bar report', line(0.25)), SILENT);
    const drawn = bar();
    expect(drawn).toContain('$0.25');
    expectResult(await send('status set nobody done'), { code: 2 });
    expectResult(await send(`status set ${id} finished`), { code: 2 });

    await leave();
    expectResult(await send(`status set ${id} blocked --msg "x < y | z"`), SILENT);
    expectResult(await send(`status set ${id} working --hook`, JSON.stringify({ session_id: UUID, hook_event_name: 'PostToolUse', prompt: SECRET })), SILENT);
    expectResult(await send('bar report', line(0.75)), SILENT);
    // What is no report of the session itself fails as ever.
    expectResult(await send(`status set s_other1 done`), CLOSED);
    expectResult(await send('session list'), CLOSED);
    expectResult(await send(`bar clear ${id}`), CLOSED);
    expectResult(await send(`status set ${id} finished`), { code: 2 });
    expectResult(await send('bar report', 'no json'), { code: 2 });
    expect(reportFolders(dataDir)).toEqual([`${id}.reports`]);
    for (const file of filesIn(dataDir)) expect(readFileSync(file).includes(SECRET), file).toBe(false);
    if (!windows) for (const file of filesIn(join(dataDir, 'hosts', `${id}.reports`))) expect(statSync(file).mode & 0o777).toBe(0o600);

    await start();
    expect(status()).toEqual({ state: 'working', msg: 'x < y | z' });
    expect(bar()).toBe(drawn.replace('0.25', '0.75'));
    await core!.whenRestored();
    expect(reportFolders(dataDir)).toEqual([]);
    for (const file of filesIn(dataDir)) expect(readFileSync(file).includes(SECRET), file).toBe(false);
    expectResult(await send(`status set ${id} done`), SILENT);
    expect(status()).toEqual({ state: 'done', msg: null });

    // Its process is gone: nobody will ever ask.
    await leave();
    await endHosts(dataDir);
    const failed = await send(`status set ${id} done`);
    expectResult(failed, CLOSED);
    expect(failed.stderr.trim()).toBe('mindal: Mindal is not running');
    expect(reportFolders(dataDir)).toEqual([]);
  }, 120_000);

  it('and the JSON on stdin are kept when the CLI is ended together with Mindal', async () => {
    const { id, env } = await open();
    // cmd.exe reads the path of the CLI from `mindal.cmd`: without other characters than its code page has.
    const script = join(newRoot(), 'ended.js');
    // An installer ends it without a word, after it has read its input.
    writeFileSync(
      script,
      `const fs = require('fs');
const [, , ...args] = process.argv;
if (args[0] === 'bar' || args.includes('--hook')) fs.readFileSync(0);
fs.writeFileSync(${JSON.stringify(join(at, 'read-'))} + process.pid, '');
setInterval(() => fs.existsSync(${JSON.stringify(join(at, 'go'))}) && process.kill(process.pid, 'SIGKILL'), 10);
`,
    );
    const ended = await writeCliShim({ binDir: join(dataDir, 'ended'), dataDir, runtime: process.execPath, script, host: await programForShim(hostBackend(dataDir)) });
    const send = (line: string, input: object = {}, extra: Record<string, string> = {}): Promise<ProcessResult> =>
      shell.run(`"${ended}${shell.extension}" ${line}`, { ...env, ...extra }, JSON.stringify({ session_id: UUID, transcript_path: '/t', prompt: SECRET, ...input }));
    const hook = (state: string): string => `status set ${id} ${state} --hook`;
    /** Makes these reports; Mindal goes when each CLI has its input. */
    const makeAndLeave = async (...reports: Array<() => Promise<ProcessResult>>): Promise<void> => {
      const results = Promise.all(reports.map((report) => report()));
      const names = (): string[] => readdirSync(at).filter((name) => name.startsWith('read-'));
      await until('the CLIs have read it', () => names().length === reports.length);
      await leave();
      writeFileSync(join(at, 'go'), '');
      for (const result of await results) expectResult(result, SILENT);
      for (const name of ['go', ...names()]) rmSync(join(at, name));
      for (const file of filesIn(dataDir)) expect(readFileSync(file).includes(SECRET), file).toBe(false);
    };
    const shown = (): unknown[] => {
      const { status, bar } = core!.model.getSession(id)!;
      return [status.state, status.msg, barText(bar, Date.now() / 1000).includes('$0.50')];
    };
    core!.model.setStatus({ session: id, state: 'working', msg: 'of the last turn' });
    await makeAndLeave(
      () => send(hook('working'), { hook_event_name: 'UserPromptSubmit' }),
      () => send('bar report', { cost: { total_cost_usd: 0.5 } }),
      // An internal thread of Codex, which reports nothing.
      () => send(hook('done'), { hook_event_name: 'Stop', transcript_path: null }),
      () => send(hook('done'), { hook_event_name: 'Stop' }, { CLAUDE_JOB_DIR: '/c/jobs/9cb27d19' }),
    );
    expect(reportFolders(dataDir).sort()).toEqual(['background.reports', `${id}.reports`]);
    const [background] = filesIn(join(dataDir, 'hosts', 'background.reports'));
    expect(JSON.parse(readFileSync(background!, 'utf8'))).toMatchObject({ state: 'done', input: { session_id: UUID, hook_event_name: 'Stop' } });
    await start();
    expect(shown()).toEqual(['working', null, true]);

    // Claude goes on after a /clear, and so does its line.
    await makeAndLeave(() => send(hook('idle'), { hook_event_name: 'SessionEnd', reason: 'clear' }));
    await start();
    expect(shown()).toEqual(['idle', null, true]);
    await makeAndLeave(() => send(`status set ${id} blocked --msg plain`));
    await start();
    expect(shown()).toEqual(['blocked', 'plain', true]);

    // Something else ended only the CLI: Mindal is told.
    writeFileSync(join(at, 'go'), '');
    expectResult(await send(hook('done'), { transcript_path: null }), SILENT);
    expect(shown()).toEqual(['blocked', 'plain', true]);
    expectResult(await send(hook('working'), { hook_event_name: 'UserPromptSubmit' }), SILENT);
    expect(shown()).toEqual(['working', null, true]);
    await core!.whenRestored();
    expect(reportFolders(dataDir)).toEqual([]);
  }, 120_000);

  it('that the CLI refuses says why, also in a terminal', async () => {
    const { id, env } = await open();
    const no = "mindal: stdin is not JSON: bar report reads Claude Code's status line JSON";
    const result = await shell.run(`"${shim}${shell.extension}" bar report`, env, 'no json');
    expectResult(result, { code: 2, stdout: '' });
    expect(result.stderr).toContain(no);
    // The session's shell is cmd.exe there.
    if (windows && shell !== cmdExe) return;
    await core!.dispatch('session.write', { session: id, text: `echo no json| "${shim}${shell.extension}" bar report` });
    await core!.dispatch('session.press', { session: id, key: 'enter' });
    await until('it is shown', async () => ((await core!.dispatch('session.read', { session: id })) as { text: string }).text.replace(/\s+/g, ' ').includes(no));
  }, 60_000);

  it('reaches a Mindal that has just started, while the shim still names the program of the one before', async () => {
    const { id, env } = await open();
    await leave();
    await start();
    // It has heard of the session since.
    expectResult(await shell.run(`"${shim}${shell.extension}" status set ${id} working --msg live`, env), SILENT);
    expectResult(await shell.run(`"${shim}${shell.extension}" bar report`, env, JSON.stringify({ session_id: UUID, cost: { total_cost_usd: 0.25 } })), SILENT);
    expect(core!.model.getSession(id)!.status.msg).toBe('live');
    const host = await programForShim(hostBackend(dataDir));
    const before = await writeCliShim({ binDir: join(dataDir, 'before'), dataDir, runtime: join(at, 'gone', 'Mindal'), script: CLI, host });
    const send = (line: string, input?: string): Promise<ProcessResult> => shell.run(`"${before}${shell.extension}" ${line}`, env, input);
    for (const [state, msg] of [['done', 'one'], ['working', 'two']] as const) {
      expectResult(await send(`status set ${id} ${state} --msg ${msg}`), SILENT);
      expect(core!.model.getSession(id)!.status).toMatchObject({ state, msg });
    }
    expectResult(await send('bar report', JSON.stringify({ session_id: UUID, cost: { total_cost_usd: 0.5 } })), SILENT);
    expect(barText(core!.model.getSession(id)!.bar, Date.now() / 1000)).toContain('$0.50');
    expect(reportFolders(dataDir)).toEqual([]);
    expectResult(await send('session list'), { ...CLOSED, stderr: expect.stringContaining('its program has moved') });
  }, 60_000);

  it('has its message as it was given, and its exit code, whatever is in the message', async () => {
    const { id, env } = await open();
    const send = (message: string, state = 'working', by = shim): Promise<ProcessResult> =>
      shell.run(`"${by}${shell.extension}" status set ${id} ${state} --msg ${shell.quote(message)}`, env);
    const messages = ['5" left', 'a "b" c" d', '5" (left) :)', '50% of 100%', 'wow! !PATH! 3^2 & co', '', 'the last'];
    for (const message of messages) {
      expectResult(await send(message), SILENT, message);
      expect(core!.model.getSession(id)!.status.msg, message).toBe(message);
      expectResult(await send(message, 'finished'), { code: 2 }, message);
    }
    const host = await programForShim(hostBackend(dataDir));
    await leave();
    // No CLI is there to do what `mindal-host keep` did not understand.
    const alone = await writeCliShim({ binDir: join(dataDir, 'alone'), dataDir, runtime: process.execPath, script: join(at, 'none.js'), host });
    for (const message of messages) {
      expectResult(await send(message, 'working', alone), SILENT, message);
      expectResult(await send(message, 'finished'), { code: 2 }, message);
    }
    expect(keptMessages(id)).toEqual(messages);
    await endHosts(dataDir);
    for (const message of messages) expectResult(await send(message), CLOSED, message);
  }, 120_000);

  it('finds its Mindal however the shim is called', async () => {
    // An unquoted path has no spaces.
    at = join(root, `dät${++counter}`);
    dataDir = join(at, 'data');
    const { id, env } = await open();
    const { MINDAL_SOCKET: _, ...outside } = env;
    const path = Object.keys(outside).find((name) => name.toUpperCase() === 'PATH')!;
    outside[path] = `${join(dataDir, 'bin')}${delimiter}${outside[path]}`;
    const cwd = join(at, 'work', 'app');
    mkdirSync(cwd, { recursive: true });
    const relative = ['..', '..', 'data', 'bin', 'mindal'].join(shell.separator);
    const full = `${shim}${shell.extension}`.replaceAll('\\', shell.separator);
    const names = ['mindal', `mindal${shell.extension}`, relative, full].flatMap((name) => [name, `"${name}"`]);
    const call = (name: string, line: string): Promise<ProcessResult> => shell.run(`${name} ${line}`, outside, '', cwd);
    for (const name of names) {
      const settings = await call(name, 'settings --json');
      expectResult(settings, { code: 0 }, name);
      expect((JSON.parse(settings.stdout) as { path: string }).path, name).toBe(join(dataDir, 'settings.yaml'));
      expectResult(await call(name, 'session list'), { code: 0, stdout: expect.stringContaining(id) }, name);
    }
    await leave();
    for (const [i, name] of names.entries()) expectResult(await call(name, `status set ${id} working --msg ${i}`), SILENT, name);
    expect(keptMessages(id)).toEqual(names.map((_name, i) => `${i}`));
  }, 120_000);
});

describe.each(shims)('%s', (_name, shell) => {
  let at = '';
  let shim = '';
  /** A shim whose `mindal-host` waits for the file `go` and ends with `keepCode`, and whose CLI ends with 3. */
  const prepare = async (keepCode: number, runtime = process.execPath): Promise<void> => {
    at = newRoot();
    const host = join(at, 'host', 'fake', windows ? 'mindal-host.exe' : 'mindal-host');
    mkdirSync(join(host, '..'), { recursive: true });
    // It is called as `mindal-host keep …`: Node runs keep.js of the current folder then.
    if (windows) copyFileSync(process.execPath, host);
    else writeFileSync(host, `#!/bin/sh\nexec ${shQuote(process.execPath)} "$@"\n`, { mode: 0o755 });
    writeFileSync(
      join(at, 'keep.js'),
      `const fs = require('fs');\nfs.appendFileSync('kept', process.argv.slice(3).join(' ') + '\\n');\nconst timer = setInterval(() => fs.existsSync('go') && (clearInterval(timer), process.exitCode = ${keepCode}), 20);\n`,
    );
    writeFileSync(join(at, 'cli.js'), "console.log(`cli ${process.argv.slice(2).join(' ')}`);\nprocess.exitCode = 3;\n");
    shim = await writeCliShim({ binDir: join(at, 'bin'), dataDir: at, runtime, script: join(at, 'cli.js'), host });
  };
  const call = (line: string): Promise<ProcessResult> => shell.run(`"${shim}${shell.extension}" ${line}`, claudeEnv(join(at, 'c'), { MINDAL_SESSION_ID: 's_1' }), '', at);

  it.each([
    [0, { code: 0, stdout: '', stderr: '' }],
    [4, { code: 4, stdout: '', stderr: expect.stringMatching(/^mindal: Mindal is not running\s*$/) }],
    [1, { code: 3, stdout: expect.stringMatching(/^cli status set s_1 working --msg a \(b\) c\s*$/), stderr: '' }],
    [102, { code: 2, stdout: '', stderr: '' }],
  ])('goes on as it began when another version replaces it while it runs (%i)', async (keepCode, expected) => {
    await prepare(keepCode);
    const result = call('status set s_1 working --msg "a (b) c"');
    await until('mindal-host runs', () => existsSync(join(at, 'kept')));
    // Whatever is read of these ends with 99. Git Bash has its file open, and Windows refuses.
    await atomicWriteAsync(shim, 'exit 99\n'.repeat(500), 0o755).catch((error: unknown) => {
      if (!windows || shell === cmdExe) throw error;
    });
    await atomicWriteAsync(`${shim}.cmd`, '@echo junk& exit /b 99\r\n'.repeat(500));
    writeFileSync(join(at, 'go'), '');
    expectResult(await result, expected);
  });

  it('lets Mindal start while it runs, with the old one where the new one cannot be written', async () => {
    await prepare(1);
    const before = readFileSync(shim, 'utf8');
    const result = call('status set s_1 working');
    await until('mindal-host runs', () => existsSync(join(at, 'kept')));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await writeCliShim({ binDir: join(at, 'bin'), dataDir: at, runtime: 'elsewhere', script: 'other.js' });
    const isHeld = windows && shell !== cmdExe;
    expect(readFileSync(shim, 'utf8') === before).toBe(isHeld);
    expect(vi.mocked(console.error).mock.calls).toHaveLength(isHeld ? 1 : 0);
    vi.restoreAllMocks();
    writeFileSync(join(at, 'go'), '');
    expectResult(await result, { code: 3, stdout: expect.stringContaining('cli status set'), stderr: '' });
  });

  it('says that Mindal is closed when its program is gone, and still keeps a report', async () => {
    await prepare(1, join(root, 'gone', 'Mindal'));
    writeFileSync(join(at, 'go'), '');
    for (const line of ['session list', 'status set s_1 working']) {
      expectResult(await call(line), { ...CLOSED, stderr: expect.stringMatching(/Mindal is not running, or its program has moved: .*gone.* is not there/) });
    }
    await prepare(0, join(root, 'gone', 'Mindal'));
    writeFileSync(join(at, 'go'), '');
    expectResult(await call('status set s_1 working'), SILENT);
  });
});

describe.runIf(!windows)('the hooks of agents while Mindal is closed', () => {
  let core: RunCore | null = null;
  const fake = join(root, 'fake');
  const agents = { claude: join(fake, 'claude'), codex: join(fake, 'codex') };
  const script = (name: string, text: string): string => {
    const path = join(fake, name);
    writeFileSync(path, text);
    chmodSync(path, 0o755);
    return path;
  };
  /** Runs `$1` as an agent runs a hook, or in another agent (`$2`) that a tool of it started. */
  const hook = join(fake, 'hook.sh');
  const inside = join(fake, 'inside.sh');
  if (!windows) {
    mkdirSync(fake);
    // `ps` shows these processes as …/claude and …/codex.
    for (const path of Object.values(agents)) symlinkSync('/bin/bash', path);
    script('hook.sh', '/bin/sh -c "$1"\nexit $?\n');
    script('inside.sh', `/bin/sh -c '"$2" ${hook} "$1"; exit $?' sh "$1" "$2"\nexit $?\n`);
  }

  afterEach(async () => {
    await core?.stop();
    core = null;
  });

  async function cli(...args: string[]): Promise<string> {
    const result = await core!.cli(args);
    expectResult(result, { code: 0 });
    return result.stdout;
  }
  const get = async (id: string): Promise<Session> => (JSON.parse(await cli('session', 'list', '--json')) as Session[]).find((s) => s.id === id)!;
  const shown = async (id: string): Promise<[string, string | null]> => {
    const { state, msg } = (await get(id)).status;
    return [state, msg];
  };
  const barOf = async (id: string): Promise<string> => barText((await get(id)).bar, Date.now() / 1000);

  /** A Mindal with a session, and the environment of an agent in it. */
  async function open(extra: Record<string, string> = {}): Promise<{ at: string; id: string; env: Record<string, string>; shim: string }> {
    const at = newRoot();
    core = await startRunCore(at);
    const id = (await cli('session', 'new', '--workspace', 'default')).trim();
    await cli('session', 'write', id, 'echo "RUN=[$MINDAL_RUN_ID]"');
    await cli('session', 'press', id, 'enter');
    const runId = await until('the run id is shown', async () => /^RUN=\[(\w+)\]/m.exec(await cli('session', 'read', id))?.[1]);
    return { at, id, shim: core.shim, env: claudeEnv(join(at, 'c'), { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: id, MINDAL_RUN_ID: runId, ...extra }) };
  }
  const start = async (at: string): Promise<void> => {
    core = await startRunCore(at);
  };

  it('of Claude Code are applied by the next start, but not those of a claude inside it', async () => {
    const { at, id, env, shim } = await open();
    const claude = (command: string, input: object, ...inner: string[]): Promise<ProcessResult> =>
      runProcess(agents.claude, [inner.length > 0 ? inside : hook, command, ...inner], env, at, JSON.stringify({ session_id: UUID, transcript_path: '/t', ...input }));
    expect(await claude(hookCommand(shim, 'working'), { hook_event_name: 'UserPromptSubmit' })).toEqual(SILENT);
    await cli('status', 'set', id, 'working', '--msg', 'the tests');
    const line = { model: { display_name: 'Haiku' }, cost: { total_cost_usd: 0.5 }, rate_limits: { five_hour: { used_percentage: 40, resets_at: Math.floor(Date.now() / 1000) + 9000 } } };
    expect(await claude(statusLineCommand(shim), line)).toEqual(SILENT);
    const drawn = await barOf(id);
    expect(drawn).toContain('40%');
    await core!.leave('SIGKILL');

    expect(await claude(hookCommand(shim, 'working'), { hook_event_name: 'PostToolUse' })).toEqual(SILENT);
    expect(await claude(statusLineCommand(shim), { ...line, rate_limits: { five_hour: { ...line.rate_limits.five_hour, used_percentage: 60 } } })).toEqual(SILENT);
    expect(await claude(hookCommand(shim, 'blocked'), { hook_event_name: 'PermissionRequest' })).toEqual(SILENT);
    // Of one that a tool of it started.
    expect(await claude(hookCommand(shim, 'done'), { hook_event_name: 'Stop' }, agents.claude)).toEqual(SILENT);
    expect(await claude(hookCommand(shim, 'done'), { hook_event_name: 'Stop' }, agents.codex)).toEqual(SILENT);
    await start(at);
    expect(await shown(id)).toEqual(['blocked', 'the tests']);
    expect((await barOf(id)).replace(/[▰▱]/g, '')).toBe(drawn.replace('40%', '60%').replace(/[▰▱]/g, ''));

    await core!.leave();
    expect(await claude(hookCommand(shim, 'done'), { hook_event_name: 'Stop' })).toEqual(SILENT);
    await start(at);
    expect(await shown(id)).toEqual(['done', null]);
    await core!.leave();
    expect(await claude(hookCommand(shim, 'idle'), { hook_event_name: 'SessionEnd', reason: 'other' })).toEqual(SILENT);
    await start(at);
    expect([await shown(id), await barOf(id)]).toEqual([['idle', null], '']);
  }, 60_000);

  it('of Codex are applied by the next start', async () => {
    const { at, id, env, shim } = await open();
    const codexHome = join(at, 'codex');
    await setupCodex({ env: { CODEX_HOME: codexHome, MINDAL_DATA_DIR: core!.dataDir, HOME: core!.home }, cwd: at });
    const { hooks } = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    const codex = (event: string, transcript: string | null = '/t', ...inner: string[]): Promise<ProcessResult> =>
      runProcess(agents.codex, [inner.length > 0 ? inside : hook, hooks[event]![0]!.hooks[0]!.command, ...inner], env, at, JSON.stringify({ session_id: UUID, transcript_path: transcript, hook_event_name: event }));
    expect(hooks.Stop![0]!.hooks[0]!.command).toContain(shim);
    for (const [event, state] of [['UserPromptSubmit', 'working'], ['PermissionRequest', 'blocked'], ['Stop', 'done'], ['Interrupt', 'idle']] as const) {
      await core!.leave();
      expect(await codex(event)).toEqual(SILENT);
      // Its internal threads, and one inside it.
      expect(await codex('PreToolUse', null)).toEqual(SILENT);
      expect(await codex('SessionEnd', '/t', agents.codex)).toEqual(SILENT);
      await start(at);
      expect((await shown(id))[0], event).toBe(state);
    }
  }, 60_000);

  it('of a background Claude session go to the session that shows it', async () => {
    const { at, id, env, shim } = await open({ CLAUDE_JOB_DIR: '/c/jobs/9cb27d19', MINDAL_RUN_ID: '0000000000000000' });
    const attach = join(at, 'claude');
    writeFileSync(attach, `#!${process.execPath}\nconsole.log('ATTACHED');\nprocess.stdin.on('data', () => process.exit(0));\n`);
    chmodSync(attach, 0o755);
    const viewer = (await cli('session', 'new', '--workspace', 'default')).trim();
    await cli('session', 'write', viewer, `${attach} attach 9cb27d19`);
    await cli('session', 'press', viewer, 'enter');
    await until('it is attached', async () => /^ATTACHED/m.test(await cli('session', 'read', viewer)));
    const background = (command: string, input: object): Promise<ProcessResult> => runProcess('/bin/sh', ['-c', command], env, at, JSON.stringify({ session_id: UUID, ...input }));
    await core!.leave('SIGKILL');
    expect(await background(hookCommand(shim, 'blocked'), { hook_event_name: 'PermissionRequest' })).toEqual(SILENT);
    expect(await background(statusLineCommand(shim), { cost: { total_cost_usd: 0.5 } })).toEqual(SILENT);
    // A claude that the background one started.
    expect(await background(hookCommand(shim, 'done'), { session_id: UUID.replace('9', '8') })).toEqual(SILENT);
    expect(reportFolders(join(at, 'data'))).toEqual(['background.reports']);
    await start(at);
    expect([await shown(id), await shown(viewer)]).toEqual([['idle', null], ['blocked', null]]);
    expect([await barOf(id), await barOf(viewer)]).toEqual(['', expect.stringContaining('$0.50')]);
    await until('they are gone', () => reportFolders(join(at, 'data')).length === 0);
    // Its end takes back what it showed.
    await cli('session', 'write', viewer, 'q\n');
    await until('it is reset', async () => (await shown(viewer))[0] === 'idle');
  }, 60_000);

  it('are read as the CLI reads them, whatever is in the fields that nobody needs', async () => {
    const { at, id, env, shim } = await open();
    const send = (args: string[], input: string, extra: object = {}): Promise<ProcessResult> => run(shim, args, { ...env, ...extra }, input);
    const hook = (state: string): string[] => ['status', 'set', id, state, '--hook'];
    /** Half an emoji, as in a text that was cut, a deep value and a number too big. */
    const rest = `"tool_response":${JSON.stringify('cut \ud83d')},"cut \\ud83d":1,"deep":${'['.repeat(5000)}${']'.repeat(5000)},"big":1e999`;
    const kept = (name: string): unknown[] => filesIn(join(at, 'data', 'hosts', `${name}.reports`)).sort().map((path) => (JSON.parse(readFileSync(path, 'utf8')) as { input: unknown }).input);
    await cli('status', 'set', id, 'blocked', '--msg', 'of the last turn');
    await core!.leave();
    expectResult(await send(hook('working'), `{${rest},"session_id":"${UUID}","hook_event_name":"UserPromptSubmit"}`), SILENT);
    expectResult(await send(hook('done'), `{"transcript_path":null,${rest}}`), SILENT);
    expectResult(await send(['bar', 'report'], `{${rest},"session_id":"${UUID}","session_name":"cut \\ud83d","cost":{${rest},"total_cost_usd":0.5}}`), SILENT);
    expect(kept(id)).toEqual([{ session_id: UUID, hook_event_name: 'UserPromptSubmit' }, { transcript_path: null }, { session_id: UUID, cost: { total_cost_usd: 0.5 } }]);
    const background = { CLAUDE_JOB_DIR: '/c/jobs/9cb27d19' };
    expectResult(await send(hook('done'), `{"session_id":"${UUID}",${rest}}`, background), SILENT);
    expect(kept('background')).toEqual([{ session_id: UUID }]);
    // Nobody could tell which session it is about.
    for (const input of ['', '{"session_id":', 'no json']) expectResult(await send(hook('done'), input, background), CLOSED);
    for (const input of ['', '{"session_id":', `{"session_id":"${UUID}"} more`]) expectResult(await send(['bar', 'report'], input), { code: 2 });
    expect([kept(id).length, kept('background').length]).toEqual([3, 1]);
    await start(at);
    expect([await shown(id), await barOf(id)]).toEqual([['working', null], expect.stringContaining('$0.50')]);
  }, 60_000);

  it('end in time and without a word when stdin never ends', async () => {
    const { at, id, env, shim } = await open();
    const all = async (): Promise<void> => {
      for (const command of [hookCommand(shim, 'blocked'), statusLineCommand(shim)]) {
        const { ms, ...result } = await run('/bin/sh', ['-c', command], env, core ? '' : 'open');
        expect(result).toEqual(SILENT);
        expect(ms).toBeLessThan(6000);
      }
    };
    // While Mindal is open, the keeping leaves stdin to the CLI, which waits half a second for a hook's.
    expectResult(await run('/bin/sh', ['-c', hookCommand(shim, 'working')], env, 'open'), SILENT);
    expect((await shown(id))[0]).toBe('working');
    await core!.leave();
    core = null;
    await all();
    await start(at);
    expect((await shown(id))[0]).toBe('blocked');
  }, 60_000);

  it('do as they did without it when mindal-host is missing, broken, of another version or slow', async () => {
    const { at, id, env, shim } = await open();
    const text = readFileSync(shim, 'utf8');
    const host = /^MINDAL_KEEP='(.*)'$/m.exec(text)![1]!;
    expect(readFileSync(host).equals(readFileSync(join('out', 'host', 'mindal-host')))).toBe(true);
    const others = [
      join(at, 'missing'),
      at,
      script('broken', '\x7fELF broken'),
      script('other', '#!/bin/sh\necho usage >&2\nexit 2\n'),
      script('killed', '#!/bin/sh\nkill -9 $$\n'),
      script('slow', '#!/bin/sh\nsleep 1\nexit 1\n'),
    ];
    const shimWith = (path: string): string => {
      const changed = join(at, `mindal-${++counter}`);
      writeFileSync(changed, text.replace(host, path), { mode: 0o755 });
      return changed;
    };
    for (const [i, path] of others.entries()) {
      expectResult(await run(shimWith(path), ['status', 'set', id, 'working', '--msg', `${i}`], env, ''), SILENT, path);
      expect(await shown(id)).toEqual(['working', `${i}`]);
    }
    await core!.leave();
    for (const path of others) expectResult(await run(shimWith(path), ['status', 'set', id, 'done'], env, ''), { code: 4, stdout: '', stderr: expect.stringContaining('Mindal is not running') }, path);
    // The folder cannot be written: a full disk, say.
    writeFileSync(join(at, 'data', 'hosts', `${id}.reports`), '');
    expectResult(await run(shim, ['status', 'set', id, 'done'], env, ''), CLOSED);
    rmSync(join(at, 'data', 'hosts', `${id}.reports`));
    await start(at);
    expect(await shown(id)).toEqual(['working', `${others.length - 1}`]);
  }, 60_000);

  it('may come many at once', async () => {
    const { at, id, env, shim } = await open();
    await core!.leave();
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => run(shim, ['status', 'set', id, 'working', '--msg', `m${i}`], env, '')));
    for (const result of results) expectResult(result, SILENT);
    const folder = join(at, 'data', 'hosts', `${id}.reports`);
    const messages = filesIn(folder).map((path) => (JSON.parse(readFileSync(path, 'utf8')) as { msg: string }).msg);
    expect(messages.sort()).toEqual(Array.from({ length: 30 }, (_, i) => `m${i}`).sort());
    await start(at);
    expect(await shown(id)).toEqual(['working', expect.stringMatching(/^m\d+$/)]);
  }, 60_000);

  it('that come while Mindal goes and is started again are neither lost nor applied late', async () => {
    const { at, id, env, shim } = await open();
    let last = 0;
    let isDone = false;
    /** One after the other, as an agent makes them. */
    const reporting = (async () => {
      while (!isDone) {
        const result = await run('/bin/sh', ['-c', `'${shim}' status set ${id} working --msg "$0"`, `${last + 1}`], env, '');
        expectResult(result, SILENT, `report ${last + 1}`);
        last++;
      }
    })();
    try {
      for (let round = 0; round < 8; round++) {
        await core!.leave(round % 2 ? 'SIGKILL' : 'SIGTERM');
        const kept = last;
        if (round % 4 > 1) await until('some were kept', () => last > kept + 3);
        await start(at);
        // What the present Mindal shows only ever goes on.
        let before = 0;
        for (let i = 0; i < 4; i++) {
          const now = Number((await shown(id))[1]);
          expect(now).toBeGreaterThanOrEqual(before);
          before = now;
        }
        expect(before).toBeGreaterThanOrEqual(kept);
        await wait(100);
      }
    } finally {
      isDone = true;
      await reporting;
    }
    expect(await shown(id)).toEqual(['working', `${last}`]);
    await until('no file is left', () => reportFolders(join(at, 'data')).length === 0);
  }, 120_000);

  it('are kept, and nothing is said, when Mindal quits before their CLI has reached it', async () => {
    const { at, id, env } = await open();
    const host = /^MINDAL_KEEP='(.*)'$/m.exec(readFileSync(core!.shim, 'utf8'))![1]!;
    const script = join(at, 'late.js');
    writeFileSync(
      script,
      `const fs = require('fs');
fs.appendFileSync(${JSON.stringify(join(at, 'began'))}, 'x');
while (!fs.existsSync(${JSON.stringify(join(at, 'go'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
process.exitCode = require('child_process').spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { stdio: 'inherit' }).status;
`,
    );
    const late = await writeCliShim({ binDir: join(at, 'late'), dataDir: join(at, 'data'), runtime: process.execPath, script, host });
    const results = Promise.all([
      run(late, ['status', 'set', id, 'blocked', '--hook'], env, JSON.stringify({ session_id: UUID })),
      run(late, ['bar', 'report'], env, JSON.stringify({ session_id: UUID, cost: { total_cost_usd: 0.5 } })),
    ]);
    await until('the CLIs have begun', () => existsSync(join(at, 'began')) && readFileSync(join(at, 'began'), 'utf8') === 'xx');
    await core!.leave();
    writeFileSync(join(at, 'go'), '');
    for (const result of await results) expectResult(result, SILENT);
    await start(at);
    expect((await shown(id))[0]).toBe('blocked');
    expect(await barOf(id)).toContain('$0.50');
  }, 60_000);

  it('are made by the CLI, and kept when it finds Mindal closed, when nobody can tell in time whether Mindal is open', async () => {
    const { at, id, env, shim } = await open();
    const host = /^MINDAL_KEEP='(.*)'$/m.exec(readFileSync(shim, 'utf8'))![1]!;
    await core!.leave();
    // To read this file takes for ever.
    const address = join(at, 'data', 'socket-path');
    rmSync(address, { force: true });
    execFileSync('mkfifo', [address]);
    const send = async (name: string, code: number, message: string): Promise<ProcessResult> => {
      const path = join(at, `${name}.js`);
      writeFileSync(path, `process.stdin.resume().on('end', () => { process.stderr.write(${code} ? 'mindal: ${name}\\n' : ''); process.exitCode = ${code}; });\n`);
      const by = await writeCliShim({ binDir: join(at, name), dataDir: join(at, 'data'), runtime: process.execPath, script: path, host });
      return run(by, ['status', 'set', id, 'blocked', '--hook', '--msg', message], env, JSON.stringify({ session_id: UUID }));
    };
    const [closed, made, refused] = await Promise.all([send('closed', 4, 'kept'), send('made', 0, 'made'), send('refused', 1, 'refused')]);
    expectResult(closed, SILENT);
    expectResult(made, SILENT);
    expectResult(refused, { code: 1, stdout: '', stderr: 'mindal: refused\n' });
    const kept = filesIn(join(at, 'data', 'hosts', `${id}.reports`)).map((path) => JSON.parse(readFileSync(path, 'utf8')) as object);
    expect(kept).toMatchObject([{ msg: 'kept', input: { session_id: UUID } }]);
    rmSync(address);
    await start(at);
    expect(await shown(id)).toEqual(['blocked', 'kept']);
  }, 60_000);
});
