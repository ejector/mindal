// Mindal's client of `mindal-host` against hosts that are not the one built here: a recorded one of
// protocol 1, and made-up ones that are newer, older, silent or broken. The tests over the present
// host are in `session-backend.test.ts`.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostClient, type HostEvents } from '../../src/core/host-client';
import { encodeFrame, FrameDecoder, FROM, TO, type Frame, type HostFile } from '../../src/core/host-protocol';
import { HostBackend } from '../../src/core/session-backend';
import type { TerminalTheme } from '../../src/core/terminal-theme';
import { HOST_PROGRAM, until } from '../host-process';
import { TestProcesses } from '../processes';
import { sanitizedEnv } from '../test-env';

const windows = process.platform === 'win32';
let dir: string;
let servers: MadeUpHost[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'mc-')));
  mkdirSync(join(dir, 'hosts'));
  servers = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers) await server.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A host as a server in this process. Never end or kill the session of one: the PID in its file is
 * the PID of the tests.
 */
class MadeUpHost {
  readonly file: HostFile;
  /** What the client sent and no test has taken yet. */
  readonly got: Frame[] = [];
  socket: Socket | null = null;
  private readonly server: Server;
  private changed: Array<() => void> = [];

  private constructor(id: string, more: Partial<HostFile>) {
    const name = randomBytes(4).toString('hex');
    const socket = windows ? `\\\\.\\pipe\\mindal-test-${name}` : join(dir, `${name}.sock`);
    this.file = { protocol: 1, version: '0.0.0', pid: process.pid, socket, token: 'the token', ...more };
    writeFileSync(join(dir, 'hosts', `${id}.json`), JSON.stringify(this.file));
    this.server = createServer((socket) => {
      const frames = new FrameDecoder();
      this.socket = socket;
      socket.on('error', () => {});
      socket.on('data', (data) => {
        frames.push(data);
        for (let frame = frames.next(); frame; frame = frames.next()) this.got.push(frame);
        for (const wake of this.changed.splice(0)) wake();
      });
    });
  }

  static async listen(id = 's_test', more: Partial<HostFile> = {}): Promise<MadeUpHost> {
    const host = new MadeUpHost(id, more);
    servers.push(host);
    await new Promise<void>((resolve) => host.server.listen(host.file.socket, resolve));
    return host;
  }

  /** The next frame of the client. */
  async next(): Promise<Frame> {
    while (this.got.length === 0) await new Promise<void>((resolve) => this.changed.push(resolve));
    return this.got.shift()!;
  }

  /** Several frames at once: `[type, payload]`, an object as JSON. */
  send(...frames: Array<[number, string | Uint8Array | object]>): void {
    const bytes = frames.map(([type, payload]) => encodeFrame(type, typeof payload === 'string' || payload instanceof Uint8Array ? payload : JSON.stringify(payload)));
    this.socket!.write(Buffer.concat(bytes));
  }

  close(): Promise<void> {
    this.socket?.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

const HELLO = { protocol: 1, version: '0.0.0', pid: 1, programPid: null, cols: 80, rows: 24, watching: true };

function answer(id: number, content: string | Uint8Array, ...about: number[]): Buffer {
  const head = Buffer.alloc(4 + 2 * about.length);
  head.writeUInt32LE(id);
  about.forEach((number, i) => head.writeUInt16LE(number, 4 + 2 * i));
  return Buffer.concat([head, Buffer.from(content as string)]);
}

/** Every event as `name content`. */
function log(client: { listen(events: HostEvents): void }): string[] {
  const events: string[] = [];
  const add = (name: string) => (content?: unknown) => void events.push(content === undefined ? name : `${name} ${typeof content === 'string' ? content : JSON.stringify(content)}`);
  client.listen({
    onOutput: add('output'), onOsc: add('osc'), onModes: add('modes'), onDirty: add('dirty'),
    onResync: add('resync'), onExit: add('exit'), onFailed: add('failed'), onClosed: add('closed'),
  });
  return events;
}

/** A client that is connected to a made-up host. */
async function connected(hello: object = HELLO): Promise<{ host: MadeUpHost; client: HostClient; events: string[] }> {
  const host = await MadeUpHost.listen();
  const client = new HostClient(host.file);
  const connecting = client.connect();
  await host.next();
  host.send([FROM.HELLO, hello]);
  await connecting;
  return { host, client, events: log(client) };
}

describe('a host of protocol 1, as recorded', () => {
  type Recorded = [from: 'client' | 'host', type: number, payload: string | { base64: string }];
  const [program, failed] = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'host', 'check', 'protocol-1.json'), 'utf8')) as [Recorded[], Recorded[]];
  const bytes = (payload: Recorded[2]): Buffer => (typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(payload.base64, 'base64'));

  /** Says what the recorded host said, when the client has said what the recorded one did. */
  async function replay(host: MadeUpHost, conversation: Recorded[]): Promise<void> {
    for (const [from, type, payload] of conversation) {
      if (from === 'host') {
        host.send([type, bytes(payload)]);
        continue;
      }
      const got = await host.next();
      const text = got.payload.toString();
      expect([got.type, type === TO.INPUT ? text : JSON.parse(text)]).toEqual([type, type === TO.INPUT ? payload : JSON.parse(payload as string)]);
    }
  }

  it('is understood, and gets what it understands', async () => {
    const host = await MadeUpHost.listen();
    const replayed = replay(host, program);
    const client = new HostClient(host.file);
    await client.connect();
    expect(client.facts).toMatchObject({ protocol: 1, version: '0.3.0', cols: 40, rows: 6, exit: null, failed: null, note: { status: 'idle' }, runId: 'run', nonce: 'nonce', watching: true });
    const events = log(client);
    const when = (event: string): Promise<true> => until(`${event} comes`, () => events.some((happened) => happened.includes(event)));
    await when('dirty');
    expect(events.splice(0).join('\n')).toBe(
      [
        'output \x1b]0;a title\x07', 'osc {"osc":0,"data":"a title"}', 'output \x1b]7;file://host/work\x1b', 'osc {"osc":7,"data":"file://host/work"}',
        'output \\\x1b]133;A\x07', 'osc {"osc":133,"data":"A"}', 'output $ \x1b[?2004h', 'modes {"bracketedPaste":true,"applicationCursor":false}', 'dirty',
      ].join('\n'),
    );
    client.resize(50, 8);
    // The recorded client's colours.
    const color = (digit: number): string => `#${digit.toString(16).repeat(6)}`;
    const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    const ansi = Object.fromEntries(names.flatMap((name, i) => [[name, color(i)], [`bright${name[0]!.toUpperCase()}${name.slice(1)}`, color(i + 8)]]));
    client.setTheme({ foreground: '#cccccc', background: '#1e1e1e', cursor: '#ffffff', selectionBackground: '#000000', ...ansi } as TerminalTheme);
    client.setNote({ status: 'working', message: 'тест 😀' });
    const screen = await client.screen();
    expect(screen).toMatchObject({ cols: 50, rows: 8 });
    expect(screen.data).toContain('before\r\n$ ');
    client.input('пример\r');
    await when('got');
    expect(await client.history()).toMatch(/^before\r\n\$ пример\r\n[^]*got пример/);
    client.watch(false);
    expect(await client.readText()).toBe('before\n$ пример\ngot пример');
    expect(await client.readText(1)).toBe('got пример');
    client.watch(true);
    client['send'](TO.HANGUP);
    await when('exit {"code":0,"signal":1}');
    client.print('\r\n[Session exited]\r\n');
    await when('exited');
    await client.sync();
    client['send'](TO.END);
    await replayed;
  });

  it('says why its program did not start', async () => {
    const host = await MadeUpHost.listen();
    const replayed = replay(host, failed);
    const client = new HostClient(host.file);
    await client.connect();
    const events = log(client);
    client['send'](TO.END);
    await replayed;
    await host.close();
    await until('the connection ended', () => events.includes('closed'));
    expect(client.facts).toMatchObject({ programPid: null, exit: null, failed: '/nowhere/program: No such file or directory (os error 2)' });
    expect(events).toEqual(['closed']);
  });
});

describe('a host of another version', () => {
  it('is used as long as it speaks a known protocol, whatever else it says', async () => {
    const { host, client, events } = await connected({ ...HELLO, version: '9.9.9', note: null, colors: 'many', exit: { code: 1, signal: null, core: true }, modes: { bracketedPaste: true, mouse: 3 } });
    expect(client.facts).toMatchObject({ version: '9.9.9', exit: { code: 1, signal: null }, modes: { bracketedPaste: true, applicationCursor: false } });
    host.send([77, 'something new'], [FROM.OUTPUT, 'text'], [0, ''], [FROM.OSC, { osc: 0, data: 'title', link: 1 }], [255, new Uint8Array(100_000)], [FROM.EXIT, { code: 0, signal: null, time: 5 }]);
    await until('it ended', () => events.includes('exit {"code":0,"signal":null}'));
    expect(events).toEqual(['output text', 'osc {"osc":0,"data":"title"}', 'exit {"code":0,"signal":null}']);
  });

  it('may leave out what Mindal can do without', async () => {
    const { client } = await connected({ protocol: 1, pid: 5, cols: 80, rows: 24 });
    expect(client.facts).toEqual({
      protocol: 1, version: '', pid: 5, programPid: null, cols: 80, rows: 24, exit: null, failed: null, title: null, folder: null, marks: [],
      modes: { bracketedPaste: false, applicationCursor: false }, note: null, runId: null, nonce: null, watching: false,
    });
  });

  it('with a newer protocol is left alone', async () => {
    const host = await MadeUpHost.listen('s_newer', { protocol: 2, version: '9.0.0' });
    const backend = new HostBackend({ dataDir: dir, program: HOST_PROGRAM });
    const connecting = backend.connect('s_newer');
    expect(JSON.parse((await host.next()).payload.toString())).toEqual({ protocol: 1, token: 'the token' });
    // Nothing else is known of its HELLO.
    host.send([FROM.HELLO, { protocol: 2, version: '9.0.0' }], [FROM.OUTPUT, 'text']);
    expect(await connecting).toMatchObject({ id: 's_newer', process: null, reason: 'its process belongs to a newer version of Mindal (9.0.0)' });
    expect(existsSync(join(dir, 'hosts', 's_newer.json'))).toBe(true);
    expect(host.got).toEqual([]);
  });
});

describe('the frames of a host', () => {
  it('wait until somebody listens', async () => {
    const host = await MadeUpHost.listen();
    const client = new HostClient(host.file);
    const connecting = client.connect();
    await host.next();
    host.send([FROM.HELLO, HELLO], [FROM.OUTPUT, 'one'], [FROM.EXIT, { code: 0, signal: null }]);
    host.socket!.end();
    await connecting;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const events = log(client);
    expect(events).toEqual([]);
    await until('the connection ended', () => events.includes('closed'));
    expect(events).toEqual(['output one', 'exit {"code":0,"signal":null}', 'closed']);
  });

  it('come one by one with what waits for an answer, also when they arrive at once', async () => {
    const { host, client, events } = await connected();
    const seen: string[] = [];
    const ask = async (question: () => Promise<unknown>): Promise<void> => {
      const later = async (): Promise<unknown> => await question();
      await later();
      seen.push(events.join());
    };
    const questions = [ask(() => client.sync()), ask(() => client.screen()), ask(() => client.readText()).catch(() => seen.push(`failed ${events.join()}`)), ask(() => client.history())];
    for (let n = 0; n < 4; n++) await host.next();
    host.send(
      [FROM.OUTPUT, 'a'], [FROM.SYNC, answer(1, '')], [FROM.OUTPUT, 'b'], [FROM.SCREEN, answer(2, 'x', 80, 24)], [FROM.OUTPUT, 'c'],
      [FROM.ERROR, { id: 3, reason: 'cannot' }], [FROM.OUTPUT, 'd'], [FROM.HISTORY, answer(4, 'x')], [FROM.OUTPUT, 'e'],
    );
    await Promise.all(questions);
    expect(seen).toEqual(['output a', 'output a,output b', 'failed output a,output b,output c', 'output a,output b,output c,output d']);
  });

  it('may end inside a character', async () => {
    const { host, client, events } = await connected();
    const smile = Buffer.from('😀');
    host.send([FROM.OUTPUT, smile.subarray(0, 1)], [FROM.OUTPUT, smile.subarray(1, 3)], [FROM.OUTPUT, smile.subarray(3)]);
    await until('it is whole', () => events.includes('output 😀'));
    // The output before the screen is in it, also the half that was not reported.
    const asked = client.screen();
    await host.next();
    host.send([FROM.OUTPUT, smile.subarray(0, 2)], [FROM.SCREEN, answer(1, Buffer.concat([Buffer.from('screen '), smile.subarray(0, 2)]), 80, 24)], [FROM.OUTPUT, smile.subarray(2)]);
    expect((await asked).data).toBe('screen ');
    await until('the rest comes', () => events.length === 2);
    expect(events).toEqual(['output 😀', 'output 😀']);
  });

  it('tell that output was dropped and that an answer cannot be given', async () => {
    const { host, client, events } = await connected();
    host.send([FROM.RESYNC, {}], [FROM.DIRTY, {}]);
    const asked = client.history();
    await host.next();
    host.send([FROM.ERROR, { id: 1, reason: 'the screen could not be read' }]);
    await expect(asked).rejects.toMatchObject({ kind: 'failed', message: 'the screen could not be read' });
    expect(events).toEqual(['resync null', 'dirty']);
    const now = { title: { osc: 0, data: 'title' }, folder: null, marks: [{ osc: 133, data: 'A' }], modes: { bracketedPaste: true, applicationCursor: false } };
    host.send([FROM.RESYNC, { ...now, later: 1 }]);
    await until('it came', () => events.length === 3);
    expect(events[2]).toBe(`resync ${JSON.stringify(now)}`);
  });

  it.each([
    ['no JSON', [FROM.OSC, 'text']],
    ['a wrong field', [FROM.EXIT, { code: 'x' }]],
    ['half an answer', [FROM.SCREEN, new Uint8Array(5)]],
  ] as const)('that make no sense end the connection: %s', async (_, frame) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { host, client, events } = await connected();
    const asked = client.sync();
    await host.next();
    host.send([FROM.OUTPUT, 'one'], frame as [number, string], [FROM.OUTPUT, 'two']);
    await expect(asked).rejects.toMatchObject({ kind: 'closed' });
    expect(events).toEqual(['output one', 'closed']);
    expect(error).toHaveBeenCalledOnce();
    await expect(client.sync()).rejects.toMatchObject({ kind: 'closed' });
  });

  it('are taken also when what listens fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { host, client } = await connected();
    const texts: string[] = [];
    client.listen({
      onOutput: (text) => {
        texts.push(text);
        throw new Error('no');
      },
    });
    host.send([FROM.OUTPUT, 'one'], [FROM.DIRTY, {}], [FROM.OUTPUT, 'two']);
    await until('both came', () => texts.length === 2);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('are sent whole before the client leaves, and nothing is reported after that', async () => {
    const { host, client, events } = await connected();
    const text = 'x'.repeat(3 << 20);
    client.input(text);
    client.setNote('last');
    const left = client.leave();
    host.send([FROM.OUTPUT, 'too late']);
    host.socket!.on('end', () => host.socket!.end());
    await left;
    let input = '';
    let frame = await host.next();
    for (; frame.type === TO.INPUT; frame = await host.next()) input += frame.payload.toString();
    expect(input === text).toBe(true);
    expect([frame.type, frame.payload.toString()]).toEqual([TO.NOTE, '"last"']);
    expect(events).toEqual([]);
  });
});

describe('a host that does not answer', () => {
  it('is there all the same', async () => {
    const host = await MadeUpHost.listen('s_silent');
    const backend = new HostBackend({ dataDir: dir, program: HOST_PROGRAM, connectTimeoutMs: 200 });
    expect(await backend.connect('s_silent')).toMatchObject({ process: null, reason: 'its process does not answer' });
    expect(existsSync(host.file.socket) || windows).toBe(true);
    expect(existsSync(join(dir, 'hosts', 's_silent.json'))).toBe(true);
  });

  it('gives no answer in time, and may give the next', async () => {
    const { host, client: first } = await connected();
    first['disconnect']();
    const client = new HostClient(host.file, 200);
    const connecting = client.connect();
    await host.next();
    host.send([FROM.HELLO, HELLO]);
    await connecting;
    log(client);
    await expect(client.readText()).rejects.toMatchObject({ kind: 'silent' });
    const next = client.readText();
    await host.next();
    await host.next();
    host.send([FROM.TEXT, answer(1, 'late')], [FROM.TEXT, answer(2, 'in time')]);
    expect(await next).toBe('in time');
  });

  it('can be killed, but not a process that got its PID later', async () => {
    const socket = windows ? `\\\\.\\pipe\\mindal-test-${randomBytes(4).toString('hex')}` : join(dir, 'hung.sock');
    const silent = spawn(process.execPath, ['-e', `require('node:net').createServer(() => {}).listen(${JSON.stringify(socket)}, () => console.log('listens'))`], {
      env: sanitizedEnv(), stdio: ['ignore', 'pipe', 'inherit'], detached: true,
    });
    const processes = new TestProcesses();
    const pid = processes.note(silent.pid, { parent: process.pid });
    try {
      await new Promise((resolve) => silent.stdout.once('data', resolve));
      writeFileSync(join(dir, 'hosts', 's_hung.json'), JSON.stringify({ protocol: 1, version: '', pid: silent.pid, socket, token: 'x' }));
      const found = await new HostBackend({ dataDir: dir, program: HOST_PROGRAM, connectTimeoutMs: 200 }).connect('s_hung');
      if (!found || found.process) throw new Error('It should not answer');
      // As if its host had written the file, and ended, before this process started.
      const path = join(dir, 'hosts', 's_hung.json');
      const { atime, mtime } = statSync(path);
      utimesSync(path, atime, new Date(mtime.getTime() - 60_000));
      await expect(found.kill()).rejects.toThrow('Cannot tell which process holds session s_hung');
      expect(processes.isAlive(pid)).toBe(true);
      utimesSync(path, atime, mtime);
      await found.kill();
      await processes.untilEnded([pid]);
      expect(existsSync(join(dir, 'hosts', 's_hung.json'))).toBe(false);
    } finally {
      silent.kill('SIGKILL');
    }
  });
});
