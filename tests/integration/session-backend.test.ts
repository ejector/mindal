// Mindal's side of `mindal-host`: starting, finding and ending real hosts, and what
// `SessionProcess` promises, for the real backend and for the fake one of the unit tests.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeCliShim } from '../../src/core/cli-shim';
import { copyHostProgram, removeUnusedHostPrograms } from '../../src/core/host-files';
import type { HostFile } from '../../src/core/host-protocol';
import { HostBackend, type HostBackendOptions, type SessionBackend, type SessionProcess, type SessionProcessEvents, type SessionStart } from '../../src/core/session-backend';
import { LIGHT_THEME } from '../../src/core/terminal-theme';
import { FakeBackend } from '../fake-backend';
import { HOST_PROGRAM, readPid, until, wait } from '../host-process';
import { leftovers } from '../leftovers';
import { removeFolder, TestProcesses } from '../processes';
import { XtermScreen } from '../screen-check';
import { sanitizedEnv } from '../test-env';

const windows = process.platform === 'win32';
const PROGRAM = join(import.meta.dirname, 'fixtures', 'host-program.mjs');
const ID = 's_test';

let dir: string;
let dataDir: string;
/** Everything that a test started, to end what a failed one leaves. */
const processes = new TestProcesses();
let sockets: string[];
let backends: HostBackend[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-back-')));
  dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  sockets = [];
  backends = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await processes.endAll();
  // A killed host leaves its socket, which may be in a folder that all hosts share.
  if (!windows) for (const socket of sockets) rmSync(socket, { force: true });
  await removeFolder(dir);
});

function backend(options: Partial<HostBackendOptions> = {}): HostBackend {
  const made = new HostBackend({ dataDir, program: HOST_PROGRAM, ...options });
  backends.push(made);
  return made;
}

const hostFile = (id = ID): HostFile => JSON.parse(readFileSync(join(dataDir, 'hosts', `${id}.json`), 'utf8')) as HostFile;

/** Notes what belongs to a session's process; there are no processes of the fake backend. */
function note(session: SessionProcess, id = ID): SessionProcess {
  if (!existsSync(join(dataDir, 'hosts', `${id}.json`))) return session;
  const { pid, programPid, exit } = session.facts;
  processes.note(pid, { commandLine: id });
  if (programPid !== null && !exit) processes.note(programPid, { parent: pid });
  sockets.push(hostFile(id).socket);
  return session;
}

const PROGRAM_START: SessionStart = { id: ID, program: process.execPath, args: [PROGRAM], cols: 80, rows: 24 };
const programStart = (more: Partial<SessionStart> = {}): SessionStart => ({ ...PROGRAM_START, cwd: dir, env: sanitizedEnv(), ...more });

type Happened = [keyof SessionProcessEvents, unknown?];

/** Listens and keeps every event. */
class Log {
  readonly events: Happened[] = [];
  private changed: Array<() => void> = [];

  constructor(readonly process: SessionProcess) {
    const add = (name: keyof SessionProcessEvents) => (content?: unknown): void => {
      this.events.push(content === undefined ? [name] : [name, content]);
      for (const wake of this.changed.splice(0)) wake();
    };
    process.listen({
      onOutput: add('onOutput'), onOsc: add('onOsc'), onModes: add('onModes'), onDirty: add('onDirty'),
      onResync: add('onResync'), onExit: add('onExit'), onFailed: add('onFailed'), onClosed: add('onClosed'),
    });
  }

  output(from = 0): string {
    return this.events.slice(from).filter(([name]) => name === 'onOutput').map(([, text]) => text).join('');
  }

  /** Waits until something holds after an event. */
  async when(what: string, holds: () => boolean, timeoutMs = 20_000): Promise<void> {
    for (const end = Date.now() + timeoutMs; !holds(); ) {
      if (Date.now() > end) throw new Error(`Timed out waiting until ${what}: ${JSON.stringify(this.events.slice(-20)).slice(-2000)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 200);
        this.changed.push(() => (clearTimeout(timer), resolve()));
      });
    }
  }

  printed(pattern: RegExp, from = 0): Promise<void> {
    return this.when(`${pattern} is printed`, () => pattern.test(this.output(from)));
  }

  has(name: keyof SessionProcessEvents): Promise<void> {
    return this.when(`${name} comes`, () => this.events.some(([event]) => event === name));
  }
}

async function run(made: SessionBackend = backend(), more: Partial<SessionStart> = {}): Promise<{ session: SessionProcess; log: Log }> {
  const session = note(await made.start(programStart(more)), more.id);
  const log = new Log(session);
  await log.printed(/ready/);
  return { session, log };
}

async function connected(made: SessionBackend, id = ID): Promise<{ session: SessionProcess; log: Log }> {
  const found = await made.connect(id);
  if (!found?.process) throw new Error(`No process: ${JSON.stringify(found)}`);
  return { session: note(found.process, id), log: new Log(found.process) };
}

const type = (session: SessionProcess, line: string): void => session.input(`${line}\r`);

async function child(session: SessionProcess, log: Log): Promise<number> {
  type(session, 'child');
  // Whole: a part of the number would be another process.
  await log.printed(/child=\d+\s/);
  const pid = Number(/child=(\d+)\s/.exec(log.output())![1]);
  return processes.note(pid, { parent: session.facts.programPid! });
}

const expectGone = (...pids: number[]): Promise<void> => processes.untilEnded(pids);

/** Stops a process (not on Windows); it goes on for a moment after the signal. */
async function stop(pid: number): Promise<void> {
  processes.signal(pid, 'SIGSTOP');
  await until(`${pid} is stopped`, () => execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('T'));
}

/** Nothing of the hosts is left in the data folder or beside it. */
function expectNoFiles(): void {
  expect(readdirSync(join(dataDir, 'hosts'))).toEqual([]);
  if (!windows) expect(sockets.filter((socket) => existsSync(socket))).toEqual([]);
}

/** One session of each backend, and how a test makes its program do something. */
const BACKENDS = {
  'mindal-host': async () => {
    const made = backend();
    const { session, log } = await run(made, { runId: 'run', nonce: 'nonce', note: { first: true } });
    type(session, 'quiet');
    // Not `quiet`, which the terminal shows as it is typed: until the program has read it, the
    // terminal takes no line of over 1,024 bytes.
    await log.printed(/echo off/);
    return {
      backend: made as SessionBackend,
      session,
      log,
      print: (text: string) => type(session, `raw ${JSON.stringify(text)}`),
      printWhileAway: async (text: string) => {
        const { session } = await connected(made);
        type(session, `raw ${JSON.stringify(text)}`);
        await until('it is printed', async () => (await session.readText()).includes('away'));
        await session.leave();
      },
      exit: (code: number) => type(session, `exit ${code}`),
    };
  },
  'the fake': async () => {
    const made = new FakeBackend();
    const session = await made.start(programStart({ runId: 'run', nonce: 'nonce', note: { first: true } }));
    const log = new Log(session);
    await made.last().output('ready\r\necho off\r\n');
    await log.printed(/echo off/);
    return {
      backend: made as SessionBackend,
      session,
      log,
      print: (text: string) => void made.last().output(text),
      printWhileAway: (text: string) => made.last().output(text),
      exit: (code: number) => void made.last().exit(code),
    };
  },
};

// ConPTY writes the output anew, so on Windows a program cannot say which bytes come.
describe.each(Object.entries(BACKENDS).filter(([name]) => !windows || name === 'the fake'))('what a session process promises: %s', (_, make) => {
  it('reports everything in the order in which it happened', async () => {
    const { session, log, print, exit } = await make();
    expect(session.facts).toMatchObject({ protocol: 1, cols: 80, rows: 24, exit: null, failed: null, note: { first: true }, runId: 'run', nonce: 'nonce', watching: true });
    await session.history();
    const from = log.events.length;
    print('before\x1b]133;A\x07\x1b]7;file://h/a%20b\x1b\\after\x1b[?2004h\x1b]0;жук\x07end');
    await log.printed(/end/, from);
    // That a save is due may come after the output.
    await session.sync();
    // The output may come in several pieces.
    const joined: Happened[] = [];
    for (const [name, content] of log.events.slice(from)) {
      if (name === 'onOutput' && joined.at(-1)?.[0] === 'onOutput') joined.push([name, `${joined.pop()![1]}${content}`]);
      else joined.push(content === undefined ? [name] : [name, content]);
    }
    // When a save is due is said somewhere among them.
    expect(joined.filter(([name]) => name === 'onDirty')).toHaveLength(1);
    expect(joined.filter(([name]) => name !== 'onDirty').map((event) => event.join('|').replace('[object Object]', JSON.stringify(event[1])))).toEqual([
      'onOutput|before\x1b]133;A\x07',
      'onOsc|{"osc":133,"data":"A"}',
      'onOutput|\x1b]7;file://h/a%20b\x1b',
      'onOsc|{"osc":7,"data":"file://h/a%20b"}',
      'onOutput|\\after\x1b[?2004h',
      'onModes|{"bracketedPaste":true,"applicationCursor":false}',
      'onOutput|\x1b]0;жук\x07',
      'onOsc|{"osc":0,"data":"жук"}',
      'onOutput|end',
    ]);
    exit(7);
    await log.has('onExit');
    expect(log.events.at(-1)).toEqual(['onExit', { code: 7, signal: null }]);
    session.print('\r\n[Session exited (code 7)]\r\n');
    await log.printed(/\[Session exited \(code 7\)\]/);
    expect(await session.readText(1)).toBe('[Session exited (code 7)]');
    await session.end();
  });

  it('runs what waits for an answer before the next event', async () => {
    const { session, log, print } = await make();
    let text = '';
    for (let n = 0; n < 400; n++) text += `line ${n} \x1b[3${n % 8}m日本\x1b[0m\r\n`;
    const screens: Array<{ screen: XtermScreen; at: number }> = [];
    print(text);
    for (let n = 0; n < 5; n++) {
      const read = async (): Promise<{ data: string; cols: number; rows: number }> => session.screen();
      const { data, cols, rows } = await read();
      const at = log.events.length;
      const screen = new XtermScreen(cols, rows);
      await screen.write(data);
      screens.push({ screen, at });
      print(`part ${n}\r\n`);
    }
    await log.printed(/part 4/);
    for (const { screen, at } of screens) {
      await screen.write(log.output(at));
      expect(screen.text()).toBe(await session.readText());
    }
    await session.end();
  });

  it('says once that the history has to be saved', async () => {
    const { session, log, print } = await make();
    const dirty = (): number => log.events.filter(([name]) => name === 'onDirty').length;
    expect(await session.history()).toContain('ready');
    const before = dirty();
    print('one\r\n');
    print('two\r\n');
    await log.printed(/two/);
    await session.sync();
    expect(dirty()).toBe(before + 1);
    expect(await session.history()).toMatch(/one\r\ntwo/);
    await session.sync();
    expect(dirty()).toBe(before + 1);
    session.print('three');
    await log.printed(/three/);
    await session.sync();
    expect(dirty()).toBe(before + 2);
    await session.end();
  });

  it('goes on when Mindal leaves, and the next one gets how things are', async () => {
    const { backend: made, session, printWhileAway } = await make();
    session.resize(60, 10);
    session.setNote({ status: 'working', text: 'half \ud83d' });
    session.watch(false);
    await session.leave();
    session.input('nobody gets this');
    await expect(session.readText()).rejects.toThrow(/went away/);

    // It is the same process for whoever comes, and never a later one of the session.
    const run = made.runOf(ID);
    expect(run).toEqual(expect.stringMatching(/./));

    await printWhileAway('\x1b]133;C\x07\x1b]133;D;1\x07\x1b]133;A\x07\x1b]2;away\x07\x1b]7;file://h/x\x07\x1b[?1hwas away\r\n');
    expect(await made.find()).toEqual([ID]);
    const { session: next, log } = await connected(made);
    expect(next.facts).toMatchObject({
      pid: session.facts.pid, programPid: session.facts.programPid, cols: 60, rows: 10, exit: null, watching: false,
      title: { osc: 2, data: 'away' }, folder: 'file://h/x', marks: [{ osc: 133, data: 'D;1' }, { osc: 133, data: 'A' }],
      modes: { bracketedPaste: false, applicationCursor: true }, note: { status: 'working', text: 'half \ufffd' }, runId: 'run', nonce: 'nonce',
    });
    await log.has('onDirty');
    expect(log.output()).toBe('');
    expect((await next.screen()).data).toContain('was away');
    expect(made.runOf(ID)).toBe(run);
    await next.end();
    expect(await made.connect(ID)).toBeNull();
    expect(await made.find()).toEqual([]);
    expect(made.runOf(ID)).toBeNull();
    const later = note(await made.start(programStart()));
    expect(made.runOf(ID)).toEqual(expect.stringMatching(/./));
    expect(made.runOf(ID)).not.toBe(run);
    await later.end();
  });

  it('names a process that is being started before it has a file', async () => {
    const made = backend();
    const starting = made.start(programStart());
    const run = made.runOf(ID);
    expect([existsSync(join(dataDir, 'hosts')), run]).toEqual([false, expect.stringMatching(/./)]);
    const session = note(await starting);
    expect(made.runOf(ID)).toBe(run);
    // The next Mindal reads the same.
    expect(backend().runOf(ID)).toBe(run);
    await session.end();
    expect(made.runOf(ID)).toBeNull();
    await expect(backend({ program: join(dir, 'nothing') }).start(programStart())).rejects.toThrow();
    expect(made.runOf(ID)).toBeNull();
  });

  it('does not take a process for gone when nobody can read which one it is', () => {
    const hosts = join(dataDir, 'hosts');
    const made = backend();
    expect(made.runOf(ID)).toBeNull();
    mkdirSync(hosts);
    expect(made.runOf(ID)).toBeNull();
    writeFileSync(join(hosts, `${ID}.json`), '{}');
    expect(made.runOf(ID)).toBeUndefined();
    rmSync(join(hosts, `${ID}.json`));
    // Something is there that cannot be read as a file.
    mkdirSync(join(hosts, `${ID}.json`));
    expect(made.runOf(ID)).toBeUndefined();
  });

  it('tells its foreground and ends at a signal', async () => {
    const { session, log } = await make();
    expect(await session.foreground()).toBeNull();
    await session.kill('SIGHUP');
    await log.has('onExit');
    expect(log.events.at(-1)).toEqual(['onExit', { code: 0, signal: 1 }]);
    expect(await session.foreground()).toBeNull();
    await session.end();
  });

  it('refuses a second process for a session, and leaves the first one and its connection alone', async () => {
    const { backend: made, session, log, print } = await make();
    await expect(made.start(programStart())).rejects.toThrow(/has a process already/);
    print('still here\r\n');
    await log.printed(/still here/);
    expect(await session.readText()).toContain('still here');
    expect(log.events.some(([name]) => name === 'onClosed')).toBe(false);
    // Also when nobody is connected to it.
    await session.leave();
    await expect(made.start(programStart())).rejects.toThrow(/has a process already/);
    const { session: next } = await connected(made);
    expect(next.facts.pid).toBe(session.facts.pid);
    await next.end();
    // Nor is there a second one while the first is being started.
    const starting = made.start(programStart());
    await expect(made.start(programStart())).rejects.toThrow(/has a process already/);
    const again = note(await starting);
    const events = new Log(again);
    await again.sync();
    expect(events.events.some(([name]) => name === 'onClosed')).toBe(false);
    await again.end();
  });

  it('does all that was sent before Mindal leaves, also behind a question', async () => {
    const { backend: made, session } = await make();
    // Whether an answer still comes is not promised.
    const answers = Promise.allSettled([session.history(), session.readText()]);
    session.print('the last line');
    session.resize(70, 12);
    session.setNote({ last: true });
    await session.leave();
    await answers;
    const { session: next } = await connected(made);
    expect(next.facts).toMatchObject({ note: { last: true }, cols: 70, rows: 12 });
    expect(await next.readText()).toContain('the last line');
    await next.end();
  });

  it('keeps no note that is too long', async () => {
    const { backend: made, session } = await make();
    expect(session.setNote({ text: 'kept' })).toBe(true);
    expect(session.setNote({ text: 'ж'.repeat(200_000) })).toBe(false);
    await session.leave();
    const { session: next } = await connected(made);
    expect(next.facts.note).toEqual({ text: 'kept' });
    await next.end();
  });
});

describe('a host of Mindal', () => {
  it('runs a program from start to end', async () => {
    const { session, log } = await run(backend(), { text: 'earlier\r\n' });
    expect(session.facts.watching).toBe(true);
    type(session, 'say привет');
    await log.printed(/привет[^]*привет/);
    session.resize(100, 30);
    await log.printed(/size=100x30/);
    expect(await session.readText()).toMatch(/^earlier\n/);
    expect(await session.screen()).toMatchObject({ cols: 100, rows: 30 });
    type(session, 'exit 3');
    await log.has('onExit');
    expect(log.events.at(-1)).toEqual(['onExit', { code: 3, signal: null }]);
    await session.end();
    await expectGone(session.facts.pid);
    expectNoFiles();
  });

  it('takes sizes, notes and input that it could not read as they are', async () => {
    const { session, log } = await run();
    session.resize(50.7, 10);
    await log.printed(/size=50x10/);
    for (const [cols, rows] of [[NaN, 10], [-5, 0], [1e9, 24]] as const) session.resize(cols, rows);
    session.resize(80, 24);
    expect(session.setNote(undefined)).toBe(true);
    session.setTheme(LIGHT_THEME);
    session.print('half \ud83d of a pair');
    expect(await session.readText()).toContain('half \ufffd of a pair');
    await session.end();
  });

  it('gives its program only what it is told to', async () => {
    vi.stubEnv('MINDAL_SESSION_ID', 's_other');
    vi.stubEnv('CLAUDECODE', '1');
    vi.stubEnv('MINDAL_LEAK', 'x');
    try {
      const report = join(dir, 'report.json');
      const env = { ...sanitizedEnv(), TEST_REPORT: report, MINDAL_SESSION_ID: ID };
      const { session } = await run(backend({ env: { MINDAL_TEST_HOST_SAVE_MS: '100000' } }), { env });
      const about = JSON.parse(readFileSync(report, 'utf8')) as { env: string[]; appPid: string };
      expect(about.appPid).toBe(String(session.facts.pid));
      expect(about.env.filter((name) => !(name in env))).not.toContainEqual(expect.stringMatching(/^(MINDAL_(?!APP_PID)|CLAUDE)/));
      expect(about.env).toContain('MINDAL_SESSION_ID');
      if (process.platform === 'linux') expect(readFileSync(`/proc/${session.facts.pid}/environ`, 'utf8')).not.toMatch(/MINDAL_LEAK|CLAUDECODE/);
      await session.end();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('shows a text without a program, and says why a program did not start', async () => {
    const made = backend();
    const shown = note(await made.start({ id: ID, program: null, cols: 40, rows: 5, text: 'only text' }));
    const log = new Log(shown);
    expect(shown.facts).toMatchObject({ programPid: null, exit: null, failed: null });
    expect(await shown.readText()).toBe('only text');
    await shown.kill();
    expect(await shown.foreground()).toBe(windows ? undefined : null);
    expect(log.events).toEqual([]);
    await shown.end();

    const failed = note(await made.start({ ...programStart(), program: join(dir, 'nothing') }));
    const events = new Log(failed);
    expect(failed.facts.failed).toMatch(windows ? /^File not found: .*nothing$/ : /nothing: /);
    await failed.sync();
    expect(events.events.filter(([name]) => name !== 'onDirty')).toEqual([]);
    await failed.end();
    expectNoFiles();
  });

  it('outlives a Mindal that is killed, and its own copy is what runs', async () => {
    // Bundled as Mindal is: the starter is a Node process of its own.
    const script = join(dir, 'starter.cjs');
    const { build } = await import('esbuild');
    await build({
      stdin: {
        contents: `import { HostBackend } from './src/core/session-backend';
          const start = ${JSON.stringify(programStart())};
          new HostBackend({ dataDir: ${JSON.stringify(dataDir)}, program: ${JSON.stringify(HOST_PROGRAM)} }).start(start).then((session) => {
            session.listen({ onOutput: (text) => text.includes('ready') && process.stdout.write('started') });
            setInterval(() => {}, 1000);
          });`,
        resolveDir: process.cwd(),
      },
      bundle: true, platform: 'node', format: 'cjs', outfile: script, logLevel: 'error',
    });
    const starter = spawn(process.execPath, [script], { env: sanitizedEnv(), stdio: ['ignore', 'pipe', 'inherit'] });
    processes.note(starter.pid, { parent: process.pid });
    let output = '';
    starter.stdout.on('data', (data: Buffer) => (output += data.toString()));
    await until('the host runs', () => output.includes('started'));
    const file = hostFile();
    processes.note(file.pid, { commandLine: ID });
    sockets.push(file.socket);
    starter.kill('SIGKILL');
    await expectGone(starter.pid!);

    const { session, log } = await connected(backend());
    expect(session.facts).toMatchObject({ pid: file.pid, exit: null, watching: false });
    if (!windows) expect(execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(file.pid)], { encoding: 'utf8' })).toContain(join(dataDir, 'host'));
    session.watch(true);
    type(session, 'say still here');
    await log.printed(/still here/);
    await session.end();
    await expectGone(file.pid, session.facts.programPid!);
  });

  it('is ended with everything it started, also by its connection alone', async () => {
    const { session, log } = await run();
    const pid = await child(session, log);
    await session.end();
    await expectGone(session.facts.pid, session.facts.programPid!, pid);
    expect(log.events.some(([name]) => name === 'onClosed')).toBe(false);
    expectNoFiles();
  });

  it.runIf(windows).each(['runs', 'has ended'])('goes after the process that serves its console, when the program %s', async (when) => {
    const { session, log } = await run();
    const server = (await leftovers('conhost', 0)).find((entry) => entry.ppid === session.facts.pid);
    processes.note(server?.pid, server);
    if (when === 'has ended') {
      type(session, 'exit 0');
      await log.has('onExit');
    }
    await session.end();
    await expectGone(session.facts.pid);
    expect(processes.alive([server!.pid])).toEqual([]);
  });

  it('is told to end its program: a signal, or on Windows the end of its console', async () => {
    const { session, log } = await run();
    const pid = await child(session, log);
    await session.kill('SIGHUP');
    await log.has('onExit');
    await session.kill('SIGKILL');
    await expectGone(session.facts.programPid!, pid);
    expect(processes.isAlive(session.facts.pid)).toBe(true);
    await session.end();
  });

  it('leaves nothing behind when it is closed while its programs still start', async () => {
    // Each ignores the hangup and starts the next one as soon as it runs; the closes come at different moments of that.
    const chain = join(dir, 'chain.cjs');
    writeFileSync(chain, `const [, , name, more] = process.argv;
      process.on('SIGHUP', () => {});
      if (more > 0) require('node:child_process').spawn(process.execPath, [__filename, name, more - 1], { stdio: 'inherit' });
      setInterval(() => {}, 1000);`);
    const made = backend();
    const close = async (delay: number): Promise<void> => {
      const line = `"${process.execPath}" "${chain}" x 2`;
      const start = windows ? { program: 'cmd.exe', args: `/d /s /c "${line}"` } : { program: '/bin/sh', args: ['-c', `${line}; true`] };
      const session = note(await made.start(programStart({ ...start, id: `s_${delay}` })), `s_${delay}`);
      session.listen({});
      await wait(delay);
      void session.kill('SIGHUP');
      await wait(300);
      await session.kill('SIGKILL');
      await session.end();
    };
    for (const first of [0, 10, 20, 30]) await Promise.all([0, 40, 80, 120, 160, 240].map((delay) => close(first + delay)));
    const left = await leftovers(chain);
    for (const entry of left) processes.note(entry.pid, { ...entry, commandLine: chain });
    expect(left.map((entry) => entry.commandLine)).toEqual([]);
  }, 120_000);

  it.runIf(windows)('leaves nothing behind when a program goes on starting others while it is closed', async () => {
    const leaf = join(dir, 'leaf.cjs');
    writeFileSync(leaf, "process.on('SIGHUP', () => {}); setInterval(() => {}, 1000);");
    // Through a cmd.exe that ends at once: nobody finds the others by their parent.
    const busy = join(dir, 'busy.cjs');
    writeFileSync(busy, `process.on('SIGHUP', () => {});
      let left = 30;
      const timer = setInterval(() => {
        require('node:child_process').spawn('cmd.exe', ['/d', '/c', 'start', '/b', process.execPath, ${JSON.stringify(leaf)}], { stdio: 'ignore' });
        if (--left === 0) clearInterval(timer);
      }, 60);
      console.log('busy');`);
    const session = note(await backend().start(programStart({ args: [busy] })));
    await new Log(session).printed(/busy/);
    await wait(400);
    void session.kill('SIGHUP');
    await wait(300);
    await session.end();
    const left = await leftovers(leaf);
    for (const entry of left) processes.note(entry.pid, { ...entry, commandLine: leaf });
    expect(left).toEqual([]);
  }, 60_000);

  it.skipIf(windows)('reaches jobs that its program left behind', async () => {
    // The shell gives the job a group of its own, and the job ignores a hangup.
    const script = `set -m; (trap '' HUP; echo job=$BASHPID; while :; do sleep 0.1; done) & wait`;
    const session = note(await backend().start(programStart({ program: '/bin/bash', args: ['--noprofile', '--norc', '-c', script.replace('$BASHPID', '$(exec sh -c "echo \\$PPID")')] })));
    const log = new Log(session);
    await log.printed(/job=\d+\s/);
    const job = Number(/job=(\d+)\s/.exec(log.output())![1]);
    processes.note(job, { parent: session.facts.programPid! });
    await session.kill('SIGHUP');
    await log.has('onExit');
    expect(processes.isAlive(job)).toBe(true);
    await session.kill('SIGKILL');
    await expectGone(job);
    await session.end();
  });

  it.skipIf(windows)('leaves a program that Mindal still reaches when it dies', async () => {
    const program = { program: '/bin/bash', args: ['--noprofile', '--norc', '-c', `trap '' HUP; echo ready; while :; do sleep 0.1; done`] };
    const { session, log } = await run(backend(), program);
    // Harmless; its program is known afterwards.
    await session.kill('SIGCONT');
    processes.signal(session.facts.pid, 'SIGKILL');
    await log.has('onClosed');
    await wait(100);
    expect(processes.isAlive(session.facts.programPid!)).toBe(true);
    await session.kill('SIGKILL');
    await expectGone(session.facts.programPid!);
    await session.end();
  });

  describe.skipIf(windows)('whose process table cannot be read', () => {
    /** Signals while there is no `ps`. */
    async function killWithoutPs(session: SessionProcess, signal: NodeJS.Signals): Promise<void> {
      const path = process.env.PATH;
      try {
        process.env.PATH = '';
        await session.kill(signal);
      } finally {
        process.env.PATH = path;
      }
    }
    const bash = (script: string): Partial<SessionStart> => ({ program: '/bin/bash', args: ['--noprofile', '--norc', '-c', script] });
    const shellPid = '$(exec sh -c "echo \\$PPID")';

    it('is told to hang up', async () => {
      const { session, log } = await run();
      await killWithoutPs(session, 'SIGHUP');
      await log.has('onExit');
      expect(log.events.at(-1)).toEqual(['onExit', { code: 0, signal: 1 }]);
      await session.end();
    });

    it('kills its program that ignores a hangup, also when the terminal is closed already', async () => {
      const { session, log } = await run(backend(), bash(`trap '' HUP; echo ready; while :; do sleep 0.1; done`));
      await killWithoutPs(session, 'SIGHUP');
      await wait(300);
      expect(processes.isAlive(session.facts.programPid!)).toBe(true);
      await killWithoutPs(session, 'SIGKILL');
      await log.has('onExit');
      expect(log.events.at(-1)).toEqual(['onExit', { code: 0, signal: 9 }]);
      await expectGone(session.facts.programPid!);
      await session.end();
    });

    it.each(['the shell runs', 'the shell has ended at the hangup'])('kills what is in the foreground in a group of its own when %s', async (when) => {
      const job = `(trap '' HUP; echo "job=${shellPid} ready"; while :; do sleep 0.1; done)`;
      const { session, log } = await run(backend(), bash(`set -m; ${job}; true`));
      const pid = Number(/job=(\d+)/.exec(log.output())![1]);
      processes.note(pid, { parent: session.facts.programPid! });
      expect(pid).not.toBe(session.facts.programPid);
      if (when !== 'the shell runs') {
        await killWithoutPs(session, 'SIGHUP');
        await log.has('onExit');
        expect(log.events.at(-1)).toEqual(['onExit', { code: 0, signal: 1 }]);
        expect(processes.isAlive(pid)).toBe(true);
      }
      await killWithoutPs(session, 'SIGKILL');
      await expectGone(pid);
      await session.end();
      await expectGone(session.facts.programPid!);
    });

    it.each(['the shell runs', 'the shell has ended at the hangup'])('kills what is left of a pipeline whose first program has ended when %s', async (when) => {
      const job = `(trap '' HUP; echo "job=${shellPid} ready"; while :; do sleep 0.1; done)`;
      const { session, log } = await run(backend(), bash(`set -m; true | ${job}; true`));
      const pid = Number(/job=(\d+)/.exec(log.output())![1]);
      processes.note(pid, { parent: session.facts.programPid! });
      // The group has the number of its first program. Nobody else gets that number while the group is there.
      const groupOf = (one: number): number => Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(one)], { encoding: 'utf8' }).stdout);
      const leader = groupOf(pid);
      expect(leader).toBeGreaterThan(1);
      expect(leader).not.toBe(pid);
      await until('its first program has ended', () => groupOf(leader) !== leader);
      if (when !== 'the shell runs') {
        await killWithoutPs(session, 'SIGHUP');
        await log.has('onExit');
        expect(processes.isAlive(pid)).toBe(true);
      }
      await killWithoutPs(session, 'SIGKILL');
      await expectGone(pid);
      await session.end();
      await expectGone(session.facts.programPid!);
    });
  });

  it('dies alone: the connection ends, and what it left is removed', async () => {
    const made = backend();
    const { session: other } = await run(made, { id: 's_other' });
    const { session, log } = await run(made);
    const question = processes.untilEnded([session.facts.pid]).then(() => session.readText());
    processes.signal(session.facts.pid, 'SIGKILL');
    await expect(question).rejects.toThrow(/went away/);
    await log.has('onClosed');
    expect(log.events.at(-1)).toEqual(['onClosed']);
    expect(await made.connect(ID)).toBeNull();
    expect(readdirSync(join(dataDir, 'hosts')).filter((name) => name.startsWith(ID))).toEqual([]);
    // Its program is still known by its PID.
    await session.kill('SIGKILL');
    await expectGone(session.facts.programPid!);
    await session.end();
    expect(await other.readText()).toContain('ready');
    await other.end();
    expectNoFiles();
  });

  it('is found again when it let this Mindal go, and ended although the connection was lost', async () => {
    const made = backend();
    const { session, log } = await run(made);
    const second = await connected(made);
    await log.has('onClosed');
    expect(second.session.facts.pid).toBe(session.facts.pid);
    await session.end();
    await expectGone(session.facts.pid, session.facts.programPid!);
    expectNoFiles();
  });
});

describe('a host that does not answer', () => {
  // A stopped process is alive and does nothing.
  it.skipIf(windows)('is never taken for one that is gone, and can be killed', async () => {
    const options = { connectTimeoutMs: 400, answerTimeoutMs: 400 };
    const made = backend(options);
    const { session, log } = await run(made);
    const pid = await child(session, log);
    const { socket } = hostFile();
    await stop(session.facts.pid);
    await expect(session.readText()).rejects.toThrow('its process does not answer');
    expect(await made.find()).toEqual([ID]);
    const found = await made.connect(ID);
    expect(found).toMatchObject({ process: null, reason: 'its process does not answer' });
    // The Mindal that is connected knows it without asking.
    await expect(made.start(programStart())).rejects.toThrow(/has a process already/);
    await expect(backend(options).start(programStart())).rejects.toThrow(/its process does not answer/);
    expect(existsSync(socket)).toBe(true);
    expect(processes.isAlive(session.facts.programPid!)).toBe(true);

    processes.signal(session.facts.pid, 'SIGCONT');
    const again = await connected(made);
    expect(await again.session.readText()).toContain('ready');
    await stop(session.facts.pid);
    await (await made.connect(ID) as { kill(): Promise<void> }).kill();
    await expectGone(session.facts.pid, session.facts.programPid!, pid);
    expectNoFiles();
  });

  it.skipIf(windows)('is killed by `end`', async () => {
    const { session, log } = await run(backend({ endTimeoutMs: 1_000 }));
    const pid = await child(session, log);
    await stop(session.facts.pid);
    await session.end();
    await expectGone(session.facts.pid, session.facts.programPid!, pid);
    expectNoFiles();
  });

  it.skipIf(windows)('can be ended again when it did not end the first time', async () => {
    const { session } = await run(backend({ endTimeoutMs: 1_000 }));
    await stop(session.facts.pid);
    // As if the system could not end it now.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    await expect(session.end()).rejects.toThrow(/does not end/);
    kill.mockRestore();
    expect(processes.isAlive(session.facts.pid)).toBe(true);
    await session.end();
    await expectGone(session.facts.pid, session.facts.programPid!);
    expectNoFiles();
  });

  it.skipIf(windows)('is not taken for gone when only its socket is', async () => {
    const made = backend({ connectTimeoutMs: 300 });
    const { session } = await run(made);
    const { socket } = hostFile();
    renameSync(socket, `${socket}.away`);
    expect(await made.connect(ID)).toMatchObject({ process: null, reason: 'its process cannot be reached' });
    expect(existsSync(join(dataDir, 'hosts', `${ID}.json`))).toBe(true);
    renameSync(`${socket}.away`, socket);
    expect((await connected(made)).session.facts.pid).toBe(session.facts.pid);
    renameSync(socket, `${socket}.away`);
    await (await made.connect(ID) as { kill(): Promise<void> }).kill();
    await expectGone(session.facts.pid, session.facts.programPid!);
    rmSync(`${socket}.away`);
    expectNoFiles();
  });
});

// The system runs no script in the place of an .exe.
describe.skipIf(windows)('a host that does not get as far as a session', () => {
  /** A backend whose host is a script: it says its PID in a file, then does what `then` says. */
  const scripted = (then: string, options: Partial<HostBackendOptions>): HostBackend => {
    const program = join(dir, 'script');
    writeFileSync(program, `#!${process.execPath}
      const { writeFileSync, mkdirSync } = require('node:fs');
      const [dataDir, id] = process.argv.slice(2);
      writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid));
      const listen = (after) => {
        const file = { protocol: 1, version: '0.0.0', pid: process.pid, socket: ${JSON.stringify(join(dir, 'x.sock'))}, token: 'x' };
        require('node:net').createServer(() => {}).listen(file.socket, () => {
          mkdirSync(dataDir + '/hosts', { recursive: true });
          writeFileSync(dataDir + '/hosts/' + id + '.json', JSON.stringify(file));
          process.stdout.end(JSON.stringify(file) + '\\n', after);
        });
      };
      setInterval(() => {}, 1000);
      ${then}`, { mode: 0o755 });
    return backend({ program, ...options });
  };
  const pidOf = (): number => {
    const pid = readPid(join(dir, 'pid'))!;
    expect(pid).not.toBeNull();
    return processes.note(pid, { commandLine: dir });
  };

  it('is killed when it says that it listens and does not answer', async () => {
    const made = scripted('listen();', { connectTimeoutMs: 300 });
    await expect(made.start(programStart())).rejects.toThrow('its process does not answer');
    expect(processes.isAlive(pidOf())).toBe(false);
    sockets.push(join(dir, 'x.sock'));
    expectNoFiles();
    expect(await made.connect(ID)).toBeNull();
  });

  it('gets no signal when it is gone already', async () => {
    const kill = vi.spyOn(process, 'kill');
    const made = scripted(`listen(() => process.kill(process.pid, 'SIGKILL'));`, { connectTimeoutMs: 2_000 });
    await expect(made.start(programStart())).rejects.toThrow('its process cannot be reached');
    expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    await expectGone(pidOf());
    sockets.push(join(dir, 'x.sock'));
    expectNoFiles();
  });

  it('is killed when it does not listen in time', async () => {
    const made = scripted('', { startTimeoutMs: 1_500 });
    await expect(made.start(programStart())).rejects.toThrow('mindal-host did not start in time');
    await expectGone(pidOf());
    expect(await made.connect(ID)).toBeNull();
  });

  it('is an error, not the end of Mindal, when there is no file descriptor left', async () => {
    const script = join(dir, 'full.cjs');
    const { build } = await import('esbuild');
    await build({
      stdin: {
        contents: `import { openSync, closeSync } from 'node:fs';
          import { spawnHost } from './src/core/session-backend';
          const open = [];
          try {
            for (;;) open.push(openSync('/dev/null'));
          } catch {}
          spawnHost(${JSON.stringify(HOST_PROGRAM)}, ${JSON.stringify(dataDir)}, ${JSON.stringify(ID)}, {}, {}).catch((error) => {
            open.forEach((fd) => closeSync(fd));
            process.stdout.write('rejected: ' + error.message);
          });`,
        resolveDir: process.cwd(),
      },
      bundle: true, platform: 'node', format: 'cjs', outfile: script, logLevel: 'error',
    });
    const output = execFileSync('/bin/sh', ['-c', 'ulimit -n 256; exec "$0" "$1"', process.execPath, script], { encoding: 'utf8', env: sanitizedEnv(), timeout: 20_000 });
    expect(output).toMatch(/^rejected: mindal-host cannot be started: .*EMFILE/);
  });
});

describe('what hosts leave', () => {
  const write = (id: string, file: Partial<HostFile> | string): void => {
    mkdirSync(join(dataDir, 'hosts'), { recursive: true });
    writeFileSync(join(dataDir, 'hosts', `${id}.json`), typeof file === 'string' ? file : JSON.stringify(file));
  };
  const nowhere = windows ? '\\\\.\\pipe\\mindal-host-nobody' : '/nonexistent/x.sock';

  it('is removed when its process is gone, also when another one has its PID', async () => {
    const made = backend({ connectTimeoutMs: 300 });
    const gone = { protocol: 1, version: '0.1.0', socket: nowhere, token: 'x' };
    write('s_gone', { ...gone, pid: 2 ** 22 + 1 });
    // These are alive, and no hosts; one of them has the session's ID in its command line.
    write('s_reused', { ...gone, pid: process.pid });
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 's_named'], { stdio: 'ignore', env: sanitizedEnv() });
    processes.note(other.pid, { parent: process.pid });
    write('s_named', { ...gone, pid: other.pid! });
    writeFileSync(join(dataDir, 'hosts', `s_a.json.${2 ** 22 + 1}-0.tmp`), '{');
    writeFileSync(join(dataDir, 'hosts', `s_b.json.${process.pid}-0.tmp`), '{');
    expect((await made.find()).sort()).toEqual(['s_gone', 's_named', 's_reused']);
    expect(await made.connect('s_gone')).toBeNull();
    expect(await made.connect('s_reused')).toBeNull();
    expect(await made.connect('s_named')).toBeNull();
    expect(processes.isAlive(other.pid!)).toBe(true);
    expect(await made.connect('s_none')).toBeNull();
    expect(readdirSync(join(dataDir, 'hosts'))).toEqual([`s_b.json.${process.pid}-0.tmp`]);
  });

  it('is kept when nobody can tell what it is', async () => {
    const made = backend({ connectTimeoutMs: 300 });
    write('s_broken', '{"protocol":1,');
    const found = await made.connect('s_broken');
    expect(found).toMatchObject({ process: null, reason: 'the file of its process cannot be read' });
    await expect((found as { kill(): Promise<void> }).kill()).rejects.toThrow(/Cannot tell which process/);
    expect(readdirSync(join(dataDir, 'hosts'))).toEqual(['s_broken.json']);
  });

  it.skipIf(windows || process.getuid?.() === 0)('is not taken for nothing when the folder cannot be read', async () => {
    const made = backend();
    expect(await made.find()).toEqual([]);
    const { session } = await run(made);
    const hosts = join(dataDir, 'hosts');
    chmodSync(hosts, 0o000);
    try {
      await expect(made.find()).rejects.toThrow(/^Cannot tell which sessions are still running: EACCES/);
      expect(await made.connect(ID)).toMatchObject({ process: null, reason: 'the file of its process cannot be read' });
    } finally {
      chmodSync(hosts, 0o700);
    }
    expect(await made.find()).toEqual([ID]);
    await session.end();
  });

  it('is replaced by a new start of the session', async () => {
    const made = backend();
    const { session } = await run(made);
    const { token } = hostFile();
    processes.signal(session.facts.pid, 'SIGKILL');
    await expectGone(session.facts.pid);
    const { session: next } = await run(made);
    expect(hostFile().token).not.toBe(token);
    await next.end();
    expectNoFiles();
  });
});

describe('the copy of mindal-host', () => {
  const copies = (): string[] => readdirSync(join(dataDir, 'host'));
  /** Another version: the program with bytes behind it, which it ignores. */
  const otherVersion = (name: string): string => {
    const path = join(dir, name);
    writeFileSync(path, Buffer.concat([readFileSync(HOST_PROGRAM), Buffer.from(name)]), { mode: 0o755 });
    return path;
  };

  it('is made whole by several at once, and only once', async () => {
    const made = await Promise.all(Array.from({ length: 8 }, () => copyHostProgram(HOST_PROGRAM, dataDir)));
    expect(new Set(made).size).toBe(1);
    expect(readFileSync(made[0]!).equals(readFileSync(HOST_PROGRAM))).toBe(true);
    if (!windows) expect(statSync(made[0]!).mode & 0o777).toBe(0o700);
    const { mtimeMs, ino } = statSync(made[0]!);
    await copyHostProgram(HOST_PROGRAM, dataDir);
    expect(statSync(made[0]!)).toMatchObject({ mtimeMs, ino });
    expect(readdirSync(dirname(made[0]!))).toEqual([windows ? 'mindal-host.exe' : 'mindal-host']);
  });

  it('is made again when it is damaged or gone', async () => {
    const made = backend();
    const copy = await copyHostProgram(HOST_PROGRAM, dataDir);
    writeFileSync(copy, 'half');
    const { session } = await run(made);
    await session.end();
    await expectGone(session.facts.pid);
    await until('the copy is removed', () => {
      try {
        rmSync(join(dataDir, 'host'), { recursive: true });
        return true;
      } catch {
        return false; // Windows still holds it
      }
    });
    const { session: next } = await run(made);
    await next.end();
    expect(readFileSync(copy).equals(readFileSync(HOST_PROGRAM))).toBe(true);
  });

  it.runIf(process.platform === 'darwin')('carries no quarantine mark', async () => {
    const program = otherVersion('downloaded');
    execFileSync('xattr', ['-w', 'com.apple.quarantine', '0081;0;Test;', program]);
    const copy = await copyHostProgram(program, dataDir);
    expect(execFileSync('xattr', [copy], { encoding: 'utf8' })).not.toContain('quarantine');
  });

  it('is what goes on when another version comes, until nobody runs it', async () => {
    // A version of its own: other tests run the program at the same time, and the copy of a program
    // that runs somewhere is kept.
    const old = backend({ program: otherVersion('old') });
    const { session } = await run(old);
    const [first] = copies();
    writeFileSync(join(dataDir, 'host', first!, 'mindal-host.1-1.tmp'), 'half');
    // An unused one, and the one of the new version.
    await copyHostProgram(otherVersion('unused'), dataDir);
    const next = backend({ program: otherVersion('next') });
    expect(await next.find()).toEqual([ID]);
    expect(copies()).toHaveLength(2);
    expect(copies()).toContain(first);
    const { session: same } = await connected(next);
    expect(await same.readText()).toContain('ready');
    await same.end();
    await expectGone(session.facts.pid);
    await until('the old copy is removed', async () => (await next.find(), copies().length === 1));
    expect(copies()).not.toContain(first);
  });

  it('that the shims name when Mindal starts stays until the start after', async () => {
    const shims = async (made: HostBackend): Promise<unknown> =>
      writeCliShim({ binDir: join(dataDir, 'bin'), dataDir, runtime: process.execPath, script: 'mindal.js', host: await made.program() });
    await shims(backend({ program: otherVersion('old') }));
    const [first] = copies();
    // As a start does it: the shims first. A call of the old one may still run.
    for (const count of [2, 1]) {
      const next = backend({ program: otherVersion('next') });
      await shims(next);
      await next.find();
      expect(copies()).toHaveLength(count);
    }
    expect(copies()).not.toContain(first);
  });

  it('is there for each of two versions that start at once', async () => {
    const both = ['one', 'two'].map((name) => backend({ program: otherVersion(name) }));
    await Promise.all(both.map((made) => made.find()));
    for (const made of both) {
      const { session } = await run(made);
      await session.end();
    }
  });

  // On Windows the system refuses it.
  it.skipIf(windows)('is not removed while the process table cannot be read', async () => {
    const { session } = await run();
    const path = process.env.PATH;
    try {
      process.env.PATH = '';
      await removeUnusedHostPrograms(dataDir, join(dataDir, 'host', 'other', 'mindal-host'));
    } finally {
      process.env.PATH = path;
    }
    expect(copies()).toHaveLength(1);
    await session.end();
  });

  it('that cannot be made is the reason why a session has no process', async () => {
    const missing = backend({ program: join(dir, 'missing') });
    await expect(missing.start(programStart())).rejects.toThrow(/ENOENT/);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await missing.find()).toEqual([]);
    expect(error).toHaveBeenCalledOnce();
    const text = join(dir, windows ? 'text.exe' : 'text');
    writeFileSync(text, 'no program');
    await expect(backend({ program: text }).start(programStart())).rejects.toThrow(/mindal-host/);
    writeFileSync(join(dataDir, 'hosts'), '');
    await expect(backend().start(programStart())).rejects.toThrow(/is not a folder of this user|\(os error \d+\)/);
    if (windows || process.getuid!() === 0) return;
    rmSync(join(dataDir, 'host'), { recursive: true });
    chmodSync(dataDir, 0o500);
    await expect(backend().start(programStart())).rejects.toThrow(/EACCES/);
    chmodSync(dataDir, 0o700);
  });
});
