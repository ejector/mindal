// The `mindal-host` process, driven over its socket as Mindal drives it (`host/PROTOCOL.md`).
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostRequest } from '../../src/core/host-protocol';
import { FROM, HOST_PROGRAM, HostClient, json, startHost, startHostFrom, TO, until, wait, type HostFile } from '../host-process';
import { removeFolder, TestProcesses } from '../processes';
import { differences, XtermScreen } from '../screen-check';
import { sanitizedEnv } from '../test-env';

const windows = process.platform === 'win32';
const PROGRAM = join(import.meta.dirname, 'fixtures', 'host-program.mjs');
const SESSION = 's_test';

let dir: string;
/** The processes that a test started, to end what a failed one leaves. */
const processes = new TestProcesses();
let hosts: HostFile[];
let clients: HostClient[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-host-')));
  hosts = [];
  clients = [];
});

afterEach(async () => {
  for (const client of clients) client.close();
  await processes.endAll();
  // A killed host leaves its socket, which may be in a folder that all hosts share.
  if (!windows) for (const { socket } of hosts) rmSync(socket, { force: true });
  await removeFolder(dir);
});

async function start(request: Partial<HostRequest> = {}, env: Record<string, string> = {}, dataDir = dir): Promise<HostFile> {
  const file = await startHost(dataDir, SESSION, request, env);
  processes.note(file.pid, { commandLine: dataDir });
  hosts.push(file);
  return file;
}

async function connect(file: HostFile): Promise<{ client: HostClient; hello: Record<string, any> }> {
  const { client, hello } = await HostClient.connect(file);
  clients.push(client);
  if (hello.programPid && !hello.exit) processes.note(hello.programPid, { parent: hello.pid });
  return { client, hello };
}

/** A host that runs the test program, ready to take commands. */
async function run(more: Partial<HostRequest> = {}, env: Record<string, string> = {}): Promise<{ file: HostFile; client: HostClient; hello: Record<string, any> }> {
  const file = await start({ program: process.execPath, args: [PROGRAM], cwd: dir, env: sanitizedEnv(), ...more }, env);
  const { client, hello } = await connect(file);
  await client.printed(/size=\S+ ready/);
  return { file, client, hello };
}

/** Types a command for the test program. */
const type = (client: HostClient, line: string): void => client.input(`${line}\r`);

/** An xterm.js with what a SCREEN answer gives a window. */
async function shown(answer: Buffer): Promise<XtermScreen> {
  const screen = new XtermScreen(answer.readUInt16LE(0), answer.readUInt16LE(2));
  await screen.write(answer.subarray(4));
  return screen;
}

const hostFiles = (): string[] => readdirSync(join(dir, 'hosts'));

/** Nothing is left of a host and its processes. */
async function expectGone(file: HostFile, ...pids: number[]): Promise<void> {
  await processes.untilEnded([file.pid, ...pids]);
  expect(hostFiles()).toEqual([]);
  if (!windows) expect(existsSync(file.socket)).toBe(false);
}

describe('a program in a host', () => {
  it('gets its arguments, folder, environment and size', async () => {
    const folder = join(dir, 'папка с 😀');
    mkdirSync(folder);
    const report = join(dir, 'report.json');
    const args = ['two words', 'say "hi"', 'back\\slash\\', '', '$HOME %PATH% *', 'жук 😀'];
    const env = { ...sanitizedEnv(), TEST_VALUE: 'значение = 😀', TEST_REPORT: report, mindal_app_pid: 'x' };
    const { file, client, hello } = await run({ args: [PROGRAM, ...args], cwd: folder, env, cols: 90, rows: 20 });
    const about = JSON.parse(readFileSync(report, 'utf8'));
    expect(about).toMatchObject({ args, value: env.TEST_VALUE, appPid: String(file.pid), tty: true });
    expect(realpathSync(about.cwd)).toBe(folder);
    // Nothing of the host's own environment.
    expect(about.env).not.toContain('MINDAL_TEST_HOST_SAVE_MS');
    expect(hello).toMatchObject({ protocol: 1, pid: file.pid, cols: 90, rows: 20, exit: null, failed: null, watching: true });
    expect(client.output()).toContain('size=90x20 ready');
  });

  it('gets input, Ctrl+C and a new size', async () => {
    const { client, hello } = await run();
    type(client, 'say привет');
    await client.printed(/\nпривет|привет.*привет/s);
    type(client, 'count');
    await client.printed(/tick 5\b/);
    client.input('\x03');
    await client.printed(/interrupted/);
    client.send(TO.RESIZE, { cols: 100, rows: 30 });
    await client.printed(/size=100x30/);
    expect(processes.isAlive(hello.programPid)).toBe(true);
    const screen = await client.ask(TO.SCREEN);
    expect([screen.readUInt16LE(0), screen.readUInt16LE(2)]).toEqual([100, 30]);
  });

  it('is told its modes, titles and marks in their place in the output', async () => {
    const { client } = await run();
    type(client, 'osc 0;a title; с пробелом');
    // On Windows the console gives the program's path as the first title.
    await client.next(FROM.OSC, (frame) => frame.payload.toString() === JSON.stringify({ osc: 0, data: 'a title; с пробелом' }));
    if (windows) return; // ConPTY tells the rest in its own order.
    const from = client.frames.length;
    type(client, `raw ${JSON.stringify('before\x1b]133;A\x07after\x1b[?2004hend')}`);
    await client.printed(/end$/, from);
    const mark = client.frames.findIndex((frame) => frame.type === FROM.OSC && json(frame).osc === 133);
    expect(client.frames[mark - 1]!.payload.toString()).toMatch(/before\x1b\]133;A\x07$/);
    expect(client.frames.slice(mark).map((frame) => [frame.type, frame.payload.toString()])).toEqual([
      [FROM.OSC, '{"osc":133,"data":"A"}'],
      [FROM.OUTPUT, 'after\x1b[?2004h'],
      [FROM.MODES, '{"bracketedPaste":true,"applicationCursor":false}'],
      [FROM.OUTPUT, 'end'],
    ]);
  });

  it.skipIf(windows)('is answered by the host, with the colours of the theme', async () => {
    const theme = { background: '#102030', foreground: '#ffffff', cursor: '#ffffff', ansi: [] };
    const { client } = await run({ theme });
    const background = `ask ${JSON.stringify('\x1b]11;?\x07')}`;
    type(client, background);
    await client.printed(/answer="\\u001b\]11;rgb:1010\/2020\/3030/);
    client.send(TO.THEME, { ...theme, background: '#405060' });
    type(client, background);
    await client.printed(/answer="\\u001b\]11;rgb:4040\/5050\/6060/);
  });

  it('ends with its exit code after its last output', async () => {
    const { client } = await run();
    type(client, 'leave 7 1');
    expect(json(await client.next(FROM.EXIT))).toEqual({ code: 7, signal: null });
    expect(client.output()).toContain('the last line');
    expect(client.frames.at(-1)!.type).toBe(FROM.EXIT);
    // Mindal's own lines still go to the screen and to the window.
    const from = client.frames.length;
    client.send(TO.PRINT, { text: '\r\n[Session exited (code 7)]\r\n' });
    await client.printed(/\[Session exited \(code 7\)\]/, from);
    expect(await client.text()).toMatch(/the last line\n+\[Session exited \(code 7\)\]$/);
  });

  it.skipIf(windows)('ends with the signal that killed it', async () => {
    const { client, hello } = await run();
    processes.signal(hello.programPid, 'SIGKILL');
    expect(json(await client.next(FROM.EXIT))).toEqual({ code: 0, signal: 9 });
  });

  it('that cannot be started fails with the reason, and its host goes on', async () => {
    for (const [request, reason] of [
      [{ program: join(dir, 'no-such-program') }, /no-such-program/],
      [{ program: 'no-such-program' }, /no-such-program/],
      [{ program: process.execPath, cwd: join(dir, 'gone') }, windows ? /Cannot create process, error code: 267/ : /cannot open the folder .*gone/],
    ] as const) {
      const file = await start({ cwd: dir, env: sanitizedEnv(), text: 'earlier', ...request });
      const { client, hello } = await connect(file);
      expect(hello).toMatchObject({ programPid: null, exit: null });
      expect(json(await client.next(FROM.FAILED)).reason).toMatch(reason);
      client.send(TO.PRINT, { text: '\r\nit did not start' });
      expect(await client.text()).toBe('earlier\nit did not start');
      client.close();
      const again = await connect(file);
      expect(again.hello.failed).toMatch(reason);
      again.client.send(TO.END);
      await expectGone(file);
    }
  });

  it.runIf(windows)('takes the rest of a command line as it is', async () => {
    const program = process.env.ComSpec!;
    const file = await start({ program, args: '/d /s /c "echo "a  b" & exit 3"', cwd: dir, env: sanitizedEnv() });
    const { client } = await connect(file);
    expect(json(await client.next(FROM.EXIT)).code).toBe(3);
    expect(await client.text()).toContain('"a  b"');
  });

  it('keeps the text that was there before it', async () => {
    const { client } = await run({ text: 'earlier output\r\n── restarted ──\r\n' });
    expect(await client.text()).toMatch(/^earlier output\n── restarted ──\n(.*\n)*size=80x24 ready/);
  });
});

describe('a host without a program', () => {
  it('shows its text and takes what is printed', async () => {
    const file = await start({ text: 'one\r\n\x1b[31mtwo\x1b[0m', cols: 30, rows: 5 });
    const { client, hello } = await connect(file);
    expect(hello).toMatchObject({ programPid: null, exit: null, failed: null, cols: 30, rows: 5 });
    client.input('nobody reads this\r');
    client.send(TO.RESIZE, { cols: 40, rows: 6 });
    client.send(TO.PRINT, { text: '\r\nthree' });
    expect(await client.text()).toBe('one\ntwo\nthree');
    expect(await client.text(1)).toBe('three');
    client.send(TO.END);
    await client.whenClosed();
    await expectGone(file);
  });
});

describe('the screen of a host', () => {
  it('is exact at its place in the output', async () => {
    const { client } = await run({ cols: 60, rows: 10 });
    const places: number[] = [];
    // Each one is asked for while the program prints: it begins anew for each, since it may be done before the next is asked for.
    while (places.length < 8) {
      const done = join(dir, `done-${places.length}`);
      const from = client.frames.length;
      type(client, `lines 750 ${done}`);
      await client.next(FROM.OUTPUT, () => true, from);
      await client.ask(TO.SCREEN);
      places.push(client.frames.findLastIndex((frame) => frame.type === FROM.SCREEN));
      await until('it printed all lines', () => existsSync(done));
    }
    const end = await shown(await client.ask(TO.SCREEN));
    const last = client.frames.length - 1;
    for (const place of places) {
      const screen = await shown(client.frames[place]!.payload.subarray(4));
      for (const frame of client.frames.slice(place, last)) if (frame.type === FROM.OUTPUT) await screen.write(frame.payload);
      expect(screen.text()).toBe(end.text());
      expect(differences(screen, end)).toEqual([]);
    }
  });

  it('comes whole when its history is larger than the limit of the output', async () => {
    let text = '';
    for (let n = 0; n < 6000; n++) {
      text += `line ${n} `;
      for (let i = 0; i < 40; i++) text += `\x1b[38;2;${n % 256};${i};7mx`;
      text += '\x1b[0m\r\n';
    }
    const file = await start({ text });
    const { client } = await connect(file);
    client.socket.pause();
    client.send(TO.SCREEN, { id: 1000 });
    client.send(TO.HISTORY, { id: 1001 });
    const synced = client.ask(TO.SYNC);
    client.socket.resume();
    await synced;
    const [screen, history] = [FROM.SCREEN, FROM.HISTORY].map((kind) => client.frames.find((frame) => frame.type === kind)!.payload);
    expect(history!.length).toBeGreaterThan(4 << 20);
    const lines = (await shown(screen!.subarray(4))).text().split('\n').filter(Boolean);
    expect(lines).toEqual(Array.from({ length: 6000 }, (_, n) => `line ${n} ${'x'.repeat(40)}`));
    expect(client.frames.some((frame) => frame.type === FROM.RESYNC)).toBe(false);
  });

  it('comes after a RESYNC when the client was too slow, which never slows the program', async () => {
    const { client } = await run();
    const done = join(dir, 'done');
    client.socket.pause();
    // Over 4 MiB, on Windows also after ConPTY left out what it could.
    type(client, `lines 200000 ${done}`);
    await until('the program printed everything', () => existsSync(done), 60_000);
    client.socket.resume();
    await client.next(FROM.RESYNC);
    const text = await until('the last line is on the screen', async () => {
      const text = (await client.ask(TO.SCREEN)).subarray(4);
      return text.includes('all lines') && text;
    });
    expect(text.toString()).toContain('line 199999');
    // The output goes on after it.
    const from = client.frames.length;
    type(client, 'say again');
    await client.printed(/again/, from);
  }, 90_000);

  it('sends output only to a client that watches', async () => {
    const { client } = await run();
    client.send(TO.WATCH, { on: false });
    await client.ask(TO.SYNC);
    const from = client.frames.length;
    type(client, 'osc 2;unwatched');
    await client.next(FROM.OSC, (frame) => json(frame).data === 'unwatched');
    expect(client.output(from)).toBe('');
    client.send(TO.WATCH, { on: true });
    type(client, 'say watched');
    await client.printed(/watched/, from);
  });
});

describe('output that keeps coming', () => {
  /** A host that collects output for an hour, while its program goes on printing. */
  async function counting(): Promise<{ file: HostFile; client: HostClient; hello: Record<string, any> }> {
    const env = { MINDAL_TEST_HOST_PAUSE_MS: '3600000' };
    const file = await start({ program: process.execPath, args: [PROGRAM], cwd: dir, env: sanitizedEnv() }, env);
    const { client, hello } = await connect(file);
    const printed = (pattern: RegExp): Promise<unknown> =>
      until(`${pattern} was printed`, async () => (await client.ask(TO.SYNC)) && pattern.test(client.output()));
    await printed(/ready/);
    type(client, 'count');
    // By then the time in which output may be the answer to the input is over.
    await printed(/tick 12\b/);
    return { file, client, hello };
  }

  it('is collected, and goes out in its place before an answer, after an input and before the end', async () => {
    const { client } = await counting();
    let from = client.frames.length;
    await wait(300);
    expect(client.frames.length).toBe(from);
    await client.ask(TO.SYNC);
    expect(client.frames.slice(from).map((frame) => frame.type)).toEqual([FROM.OUTPUT, FROM.SYNC]);
    expect(client.output(from)).toMatch(/tick \d+\s+tick \d+/);

    from = client.frames.length;
    await until('an input brings what waits', () => {
      client.input('\r');
      return /tick/.test(client.output(from));
    });
    client.input('\x03');
    type(client, 'leave 3 300');
    expect(json(await client.next(FROM.EXIT))).toEqual({ code: 3, signal: null });
    expect(client.output(from)).toMatch(/interrupted.*the last line/s);
    const ticks = [...client.output().matchAll(/tick (\d+)/g)].map((match) => Number(match[1]));
    expect(ticks).toEqual(ticks.map((_, n) => n + 1));
  });

  it('goes out for a new size, and holds up neither a new client nor the end', async () => {
    const { file, client, hello } = await counting();
    const before = client.frames.length;
    let cols = 80;
    await until('a new size brings what waits', () => {
      client.send(TO.RESIZE, { cols: ++cols, rows: 24 });
      return /tick/.test(client.output(before));
    });
    client.close();
    const { client: second } = await connect(file);
    expect(await second.text()).toMatch(/tick 12\b/);
    second.send(TO.WATCH, { on: true });
    await second.next(FROM.OUTPUT);
    // The first pieces go out one by one.
    await wait(50);
    await second.ask(TO.SYNC);
    const from = second.frames.length;
    await wait(100);
    expect(second.frames.length).toBe(from);
    if (windows) second.send(TO.END);
    else processes.signal(file.pid, 'SIGTERM');
    await expectGone(file, hello.programPid);
  });
});

describe('a host whose client went', () => {
  it('goes on, and a later client gets everything that happened', async () => {
    const note = { status: 'working', message: 'тест', nested: [1, null, { a: 'b' }] };
    const { file, client, hello } = await run({ note: { old: true }, runId: 'run-1', nonce: 'nonce-1' });
    expect(hello).toMatchObject({ note: { old: true }, runId: 'run-1', nonce: 'nonce-1' });
    client.send(TO.NOTE, note);
    // Too long to be kept.
    client.send(TO.NOTE, { text: 'x'.repeat(300_000) });
    type(client, 'osc 0;the title');
    await client.next(FROM.OSC, (frame) => json(frame).data === 'the title');
    type(client, 'count');
    await client.printed(/tick 3\b/);
    client.close();

    const { client: second, hello: later } = await connect(file);
    expect(later).toMatchObject({ note, runId: 'run-1', nonce: 'nonce-1', title: { osc: 0, data: 'the title' }, programPid: hello.programPid, exit: null, watching: false });
    second.send(TO.WATCH, { on: true });
    const now = (await second.ask(TO.TEXT)).toString();
    const last = Number([...now.matchAll(/tick (\d+)/g)].at(-1)![1]);
    await second.printed(new RegExp(`tick ${last + 3}\\b`));
    const ticks = [...(await second.text()).matchAll(/^tick (\d+)$/gm)].map((match) => Number(match[1]));
    expect(ticks).toEqual(ticks.map((_, n) => n + 1));
    second.input('\x03');
    await second.printed(/interrupted/);
  });

  it('keeps the exit code and the last output of its program', async () => {
    const { file, client, hello } = await run();
    type(client, 'leave 5 300');
    await client.ask(TO.SYNC);
    client.close();
    await processes.untilEnded([hello.programPid]);
    const later = await until('the host knows it', async () => {
      const connected = await connect(file);
      if (connected.hello.exit) return connected;
      connected.client.close();
      return undefined;
    });
    expect(later.hello).toMatchObject({ exit: { code: 5, signal: null }, programPid: hello.programPid });
    expect(await later.client.text()).toMatch(/the last line$/);
    later.client.send(TO.END);
    await expectGone(file);
  });

  it('writes the history from time to time', async () => {
    const snapshot = join(dir, 'history', `${SESSION}.snap`);
    // Nothing can be written there at first: that must not hurt.
    writeFileSync(join(dir, 'history'), '');
    const { file, client } = await run({}, { MINDAL_TEST_HOST_SAVE_MS: '50' });
    type(client, 'count');
    await client.printed(/tick 3\b/);
    client.close();
    // It tries several times meanwhile.
    const { client: second } = await connect(file);
    await second.next(FROM.DIRTY);
    second.send(TO.WATCH, { on: true });
    await second.printed(/tick 20\b/);
    second.close();
    rmSync(join(dir, 'history'));
    await until('the history is written', () => existsSync(snapshot) && /tick 21\b/.test(readFileSync(snapshot, 'utf8')));
    if (!windows) expect(statSync(snapshot).mode & 0o777).toBe(0o600);

    // A client is there now: it saves the history itself, when the host says so.
    const { client: third } = await connect(file);
    await third.ask(TO.HISTORY);
    const { mtimeMs } = statSync(snapshot);
    third.send(TO.WATCH, { on: true });
    await third.next(FROM.DIRTY);
    const from = third.frames.length;
    await third.next(FROM.OUTPUT, () => third.output(from).split('tick').length > 10, from);
    expect(statSync(snapshot).mtimeMs).toBe(mtimeMs);
    expect(readdirSync(join(dir, 'history'))).toEqual([`${SESSION}.snap`]);
  });

  it.skipIf(windows)('writes the history and ends at SIGTERM', async () => {
    const { file, client, hello } = await run();
    type(client, 'say what was said');
    await client.printed(/said\r\n.*said/s);
    client.close();
    processes.signal(file.pid, 'SIGTERM');
    await expectGone(file, hello.programPid);
    expect(readFileSync(join(dir, 'history', `${SESSION}.snap`), 'utf8')).toContain('what was said');
  });
});

describe('a client that goes', () => {
  it.each(['right after it wrote', 'after it stopped reading', 'without waiting for anything', 'only when the next one comes'])('loses nothing that it wrote: %s', async (how) => {
    const { file, client: first } = await run();
    // What the host wants to send when the client is gone must not matter.
    type(first, 'lines 1000000000');
    await first.ask(TO.SYNC);
    first.close();
    for (let round = 0; round < 40; round++) {
      let client: HostClient;
      if (how === 'without waiting for anything') {
        client = await HostClient.open(file);
        clients.push(client);
        client.send(TO.HELLO, { protocol: 1, token: file.token });
      } else {
        ({ client } = await connect(file));
        client.send(TO.WATCH, { on: true });
        await client.next(FROM.OUTPUT);
        if (how === 'after it stopped reading') {
          client.socket.pause();
          await wait(20);
        }
      }
      await client.send(TO.NOTE, { round });
      if (how !== 'only when the next one comes') client.close();
      const { client: next, hello } = await connect(file);
      expect(hello.note).toEqual({ round });
      await client.whenClosed();
      next.close();
    }
  });

  it('ends the host with an END that it wrote right before', async () => {
    for (let round = 0; round < (windows ? 6 : 20); round++) {
      const { file, client, hello } = await run();
      type(client, 'lines 1000000000');
      await client.printed(/line 100\b/);
      // The host is still busy with these when the client is gone.
      for (let id = 0; id < 1000; id++) client.send(TO.SYNC, { id });
      await client.send(TO.END);
      client.close();
      await expectGone(file, hello.programPid);
    }
  });

  it('is told that the history has to be saved, also when it came while the host wrote it', async () => {
    const { file, client } = await run({}, { MINDAL_TEST_HOST_SAVE_MS: '1' });
    type(client, 'count');
    await client.printed(/tick 3\b/);
    client.close();
    for (let round = 0; round < 60; round++) {
      const { client: next } = await connect(file);
      await next.next(FROM.DIRTY);
      next.close();
      await wait(round % 10);
    }
  });

  it.each(windows ? ['END'] : ['END', 'SIGTERM'])('leaves a whole history when %s comes while the host writes it', async (how) => {
    for (let round = 0; round < (windows ? 6 : 20); round++) {
      const dataDir = join(dir, String(round));
      mkdirSync(dataDir);
      const file = await start({ program: process.execPath, args: [PROGRAM], cwd: dir, env: sanitizedEnv(), text: 'earlier' }, { MINDAL_TEST_HOST_SAVE_MS: '30' }, dataDir);
      const { client, hello } = await connect(file);
      type(client, 'count');
      await client.printed(/tick 1\b/);
      client.close();
      await wait(25 + round);
      if (how === 'SIGTERM') processes.signal(file.pid, 'SIGTERM');
      else {
        const last = await HostClient.open(file);
        last.send(TO.HELLO, { protocol: 1, token: file.token });
        last.send(TO.END);
      }
      await processes.untilEnded([file.pid, hello.programPid]);
      const history = existsSync(join(dataDir, 'history')) ? readdirSync(join(dataDir, 'history')) : [];
      if (how === 'SIGTERM' || history.length > 0) {
        expect(history).toEqual([`${SESSION}.snap`]);
        expect(readFileSync(join(dataDir, 'history', `${SESSION}.snap`), 'utf8')).toMatch(/^earlier[^]*ready[^]*tick 1\b/);
      }
    }
  });

  it('keeps its connection as long as it reads, however many events there are', async () => {
    const { client } = await run();
    const done = join(dir, 'done');
    type(client, `shortMarks 600000 ${done}`);
    await until('the program printed everything', () => existsSync(done), 60_000);
    await client.ask(TO.SCREEN);
    const from = client.frames.length;
    type(client, 'say still here');
    await client.printed(/still here/, from);
    expect(client.closed).toBe(false);
  }, 90_000);

  it('gets how things are now when it was too slow for the events', async () => {
    const { client } = await run({}, { MINDAL_TEST_HOST_STUCK_MS: '3600000' });
    type(client, 'osc 7;file:///tmp/here');
    await client.next(FROM.OSC, (frame) => json(frame).osc === 7);
    client.socket.pause();
    const done = join(dir, 'done');
    type(client, `marks 40000 ${done}`);
    await until('the program printed everything', () => existsSync(done), 60_000);
    client.socket.resume();
    const resync = json(await client.next(FROM.RESYNC, (frame) => json(frame).marks !== undefined));
    expect(resync).toMatchObject({ folder: 'file:///tmp/here', modes: { bracketedPaste: false, applicationCursor: false } });
    expect(resync.marks).toHaveLength(64);
    await client.ask(TO.SCREEN);
    const from = client.frames.length;
    type(client, 'osc 133;A');
    await client.next(FROM.OSC, (frame) => json(frame).data === 'A', from);
    type(client, 'say still here');
    await client.printed(/still here/, from);
    // Far from all of them came.
    expect(client.frames.filter((frame) => frame.type === FROM.OSC).length).toBeLessThan(30_000);
  }, 90_000);

  it('is let go when it reads nothing and too many events wait for it', async () => {
    const { file, client, hello } = await run({}, { MINDAL_TEST_HOST_STUCK_MS: '100' });
    client.socket.pause();
    const done = join(dir, 'done');
    type(client, `marks 40000 ${done}`);
    await until('the program printed everything', () => existsSync(done), 60_000);
    client.socket.resume();
    await client.whenClosed();
    const { client: next, hello: later } = await connect(file);
    expect(later).toMatchObject({ programPid: hello.programPid, exit: null });
    next.send(TO.WATCH, { on: true });
    type(next, 'say still here');
    await next.printed(/still here/);
  }, 90_000);
});

describe('the connection', () => {
  it('needs the token', async () => {
    const { file, client } = await run();
    for (const hello of [{ protocol: 1, token: 'x'.repeat(32) }, { protocol: 1 }, 'no json']) {
      const stranger = await HostClient.open(file);
      stranger.send(TO.HELLO, hello);
      await stranger.whenClosed();
      expect(stranger.frames).toEqual([]);
    }
    const eager = await HostClient.open(file);
    eager.send(TO.TEXT, { id: 1 });
    await eager.whenClosed();
    expect(eager.frames).toEqual([]);
    // The client that is there stays.
    expect(await client.text()).toContain('ready');
  });

  it('is closed without a HELLO in time', async () => {
    const file = await start({ text: 'here' }, { MINDAL_TEST_HOST_HELLO_MS: '400' });
    const { client } = await connect(file);
    const silent = await HostClient.open(file);
    const slow = await HostClient.open(file);
    clients.push(silent, slow);
    const from = Date.now();
    // Each byte comes in time, the frame does not.
    for (const byte of [TO.HELLO, 100, 0, 0, 0, 123, 125]) {
      slow.sendBytes(Buffer.from([byte]));
      await wait(100);
    }
    await silent.whenClosed();
    await slow.whenClosed();
    expect(Date.now() - from).toBeLessThan(5_000);
    expect([silent.frames, slow.frames]).toEqual([[], []]);
    // The time is only for the HELLO.
    expect(await client.text()).toBe('here');
  });

  it('gives a first client that comes late how things are, not what happened', async () => {
    const more = { program: process.execPath, args: [PROGRAM], cwd: dir, env: sanitizedEnv() };
    const file = await start(more, { MINDAL_TEST_HOST_FIRST_CLIENT_MS: '1' });
    await wait(1_000);
    const { client, hello } = await connect(file);
    expect(hello.watching).toBe(false);
    await until('the program is ready', async () => (await client.text()).includes('ready'));
    expect(client.output()).toBe('');
  });

  it('is only for the user', async () => {
    const file = await start();
    if (windows) {
      const name = file.socket.split('\\').at(-1);
      const script =
        `$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', '${name}', 'InOut'); $pipe.Connect(5000); ` +
        "$security = [IO.Pipes.PipesAclExtensions]::GetAccessControl($pipe); $security.GetSecurityDescriptorSddlForm('Access'); " +
        '$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ' +
        // Written the same way: some users have a short name there.
        '[Security.AccessControl.RawSecurityDescriptor]::new("D:P(A;;FA;;;$user)").GetSddlForm(\'Access\')';
      const [access, expected] = execFileSync('pwsh', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim().split(/\r?\n/);
      expect(access).toMatch(/^D:P\(A;;FA;;;[^)]+\)$/);
      expect(access).toBe(expected);
      return;
    }
    expect(statSync(file.socket).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'hosts')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'hosts', `${SESSION}.json`)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dir, 'hosts', `${SESSION}.json`), 'utf8'))).toEqual(file);
  });

  it.skipIf(windows)('is in a private folder when the path would be too long', async () => {
    const deep = join(dir, 'x'.repeat(100));
    mkdirSync(deep);
    const file = await start({ text: 'here' }, {}, deep);
    expect(file.socket).toMatch(new RegExp(`^/tmp/mindal-${process.getuid!()}/${SESSION}-[0-9a-f]+\\.sock$`));
    expect(statSync(join(file.socket, '..')).mode & 0o777).toBe(0o700);
    const { client } = await connect(file);
    expect(await client.text()).toBe('here');
    client.send(TO.END);
    await until('the socket is gone', () => !existsSync(file.socket));
  });

  it('goes to a new client, which replaces the old one', async () => {
    const { file, client } = await run();
    const silent = await HostClient.open(file);
    clients.push(silent);
    const second = await connect(file);
    await client.whenClosed();
    // It came before the new one and may not take its place later.
    await silent.whenClosed();
    second.client.send(TO.WATCH, { on: true });
    type(second.client, 'say second');
    await second.client.printed(/second/);
  });

  it('survives frames that make no sense', async () => {
    const { file, client, hello } = await run();
    // Of a later version: ignored, also with fields that are not known.
    client.send(200, 'something');
    client.send(TO.RESIZE, { cols: 50, rows: 10, pixels: true });
    client.send(TO.RESIZE, { cols: 1e9, rows: 0 });
    client.send(TO.RESIZE, { cols: 50, rows: 10 });
    await client.printed(/size=50x10/);

    const head = (kind: number, length: number): Buffer => Buffer.from([kind, ...new Uint8Array(new Uint32Array([length]).buffer)]);
    for (const bytes of [
      head(TO.INPUT, 0xffffffff),
      Buffer.concat([head(TO.RESIZE, 3), Buffer.from('{"c')]),
      Buffer.concat([head(TO.SCREEN, 2), Buffer.from('{}')]),
      Buffer.concat([head(TO.PRINT, 4), Buffer.from([0xff, 0xfe, 0, 1])]),
    ]) {
      const { client: broken } = await connect(file);
      broken.sendBytes(bytes);
      await broken.whenClosed();
    }
    // One that goes in the middle of a frame.
    for (const bytes of [head(TO.INPUT, 100), Buffer.from([TO.INPUT, 1])]) {
      const { client: broken } = await connect(file);
      broken.sendBytes(bytes);
      broken.close();
    }
    const last = await connect(file);
    expect(last.hello).toMatchObject({ programPid: hello.programPid, exit: null, cols: 50, rows: 10 });
    last.client.send(TO.WATCH, { on: true });
    type(last.client, 'say still here');
    await last.client.printed(/still here/);
  });
});

describe('a host', () => {
  it('refuses a wrong start and leaves nothing', async () => {
    await expect(startHost(dir, '../evil', {})).rejects.toThrow(/is no session ID/);
    await expect(startHost(dir, SESSION, { cols: 'wide' as never })).rejects.toThrow(/wrong request/);
    await expect(startHost(join(dir, 'gone'), SESSION, {})).rejects.toThrow(/\(os error \d+\)/);
    writeFileSync(join(dir, 'hosts'), '');
    await expect(startHost(dir, SESSION, { program: process.execPath })).rejects.toThrow(/is not a folder of this user|\(os error \d+\)/);
    expect(readdirSync(dir)).toEqual(['hosts']);
  });

  it.skipIf(windows)('goes on after SIGHUP', async () => {
    const { file, client } = await run();
    processes.signal(file.pid, 'SIGHUP');
    await wait(300);
    type(client, 'say still here');
    await client.printed(/still here/);
    client.close();
    processes.signal(file.pid, 'SIGHUP');
    await wait(300);
    const { client: next } = await connect(file);
    expect(await next.text()).toContain('still here');
  });

  it('holds no other file of its starter open', async () => {
    const child = spawn(HOST_PROGRAM, [dir, SESSION], { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit', 'pipe'], env: sanitizedEnv() });
    const other = child.stdio[3] as Socket;
    let isOpen = true;
    // As the output of the app: who reads it waits for its end.
    other.on('error', () => {}).on('close', () => (isOpen = false)).resume();
    let output = '';
    child.stdout!.on('data', (data: Buffer) => (output += data.toString()));
    child.stdin!.end(JSON.stringify({ cols: 80, rows: 24, program: process.execPath, args: [PROGRAM], env: sanitizedEnv(), cwd: dir }));
    const file = await until('the host runs', () => output.includes('\n') && (JSON.parse(output) as HostFile));
    processes.note(file.pid, { parent: process.pid });
    hosts.push(file);
    const { hello } = await connect(file);
    await until('it is closed', () => !isOpen, 5000);
    expect(processes.alive([file.pid, hello.programPid])).toEqual([file.pid, hello.programPid]);
  });

  it('starts nothing when its starter is gone before it could be found', async () => {
    const child = spawn(HOST_PROGRAM, [dir, SESSION], { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: sanitizedEnv() });
    processes.note(child.pid, { parent: process.pid });
    // What the system does with the pipes of a process that was killed.
    child.stdout.destroy();
    child.stderr.destroy();
    await Promise.all([once(child.stdout, 'close'), once(child.stderr, 'close')]);
    const ended = once(child, 'exit');
    const mark = join(dir, 'ran');
    child.stdin.end(JSON.stringify({ cols: 80, rows: 24, program: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, '')`], env: sanitizedEnv(), cwd: dir }));
    expect(await ended).toEqual([1, null]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('outlives its killed starter', async () => {
    const request = { program: process.execPath, args: [PROGRAM], cwd: dir, env: sanitizedEnv() };
    const { starter, file } = await startHostFrom(process.execPath, dir, SESSION, request);
    processes.note(starter.pid, { parent: process.pid });
    processes.note(file.pid, { commandLine: dir });
    hosts.push(file);
    const { client, hello } = await connect(file);
    await client.printed(/ready/);
    starter.kill('SIGKILL');
    await processes.untilEnded([starter.pid!]);
    type(client, 'say alive');
    await client.printed(/alive.*alive/s);
    client.close();
    const later = await connect(file);
    expect(later.hello).toMatchObject({ programPid: hello.programPid, exit: null });
  });

  it.each([
    ['END', [TO.END]],
    ['a HANGUP and END at once', [TO.HANGUP, TO.END]],
  ])('leaves nothing after %s, also when its program still runs', async (_, frames) => {
    const { file, client, hello } = await run();
    type(client, 'child');
    const child = Number((await client.printed(/child=(\d+)\s/))[1]);
    processes.note(child, { parent: hello.programPid });
    expect(processes.isAlive(child)).toBe(true);
    for (const frame of frames) client.send(frame);
    await client.whenClosed();
    await expectGone(file, hello.programPid, child);
    expect(existsSync(join(dir, 'history'))).toBe(false);
  });

  it.each([['{}', {}], ['nothing', '']])('ends its program at HANGUP with %s and goes on until END', async (_, content) => {
    const { file, client, hello } = await run();
    type(client, 'child');
    const child = Number((await client.printed(/child=(\d+)\s/))[1]);
    processes.note(child, { parent: hello.programPid });
    client.send(TO.HANGUP, content);
    await client.next(FROM.EXIT);
    await processes.untilEnded([hello.programPid, child]);
    expect(await client.text()).toContain('ready');
    expect(processes.isAlive(file.pid)).toBe(true);
    client.send(TO.END);
    await expectGone(file);
  });
});
