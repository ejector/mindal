// The real `mindal-host` (`out/host/`) as a process, and a client that speaks `host/PROTOCOL.md`
// with it, for tests. The client knows only the frames: what it sends and gets is what a test says.
import { spawn, type ChildProcess } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { sanitizedEnv } from './test-env';

// From the repository's root, where every test runner starts: Playwright and vitest name the folder
// of a file in different ways.
export const HOST_PROGRAM = resolve('out', 'host', process.platform === 'win32' ? 'mindal-host.exe' : 'mindal-host');

/** The types of the frames to the host (`TO`) and from it (`FROM`). */
export const TO = { HELLO: 1, INPUT: 2, RESIZE: 3, THEME: 4, NOTE: 5, WATCH: 6, SCREEN: 7, HISTORY: 8, TEXT: 9, PRINT: 10, SYNC: 11, HANGUP: 12, END: 13 };
export const FROM = { HELLO: 64, OUTPUT: 65, OSC: 66, MODES: 67, DIRTY: 68, SCREEN: 69, HISTORY: 70, TEXT: 71, SYNC: 72, RESYNC: 73, EXIT: 74, FAILED: 75, ERROR: 76 };
/** The answer to each request. */
const ANSWERS: Record<number, number> = { [TO.SCREEN]: FROM.SCREEN, [TO.HISTORY]: FROM.HISTORY, [TO.TEXT]: FROM.TEXT, [TO.SYNC]: FROM.SYNC };

/** `<data folder>/hosts/<session id>.json`. */
export interface HostFile {
  protocol: number;
  version: string;
  pid: number;
  socket: string;
  token: string;
}

export interface HostRequest {
  program?: string | null;
  args?: string[] | string;
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  text?: string;
  theme?: unknown;
  note?: unknown;
  runId?: string;
  nonce?: string;
}

export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits until `check` gives something that is neither false nor undefined nor null. */
export async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 20_000): Promise<NonNullable<Exclude<T, false>>> {
  for (const end = Date.now() + timeoutMs; ; await wait(20)) {
    const value = await check();
    if (value !== false && value !== undefined && value !== null) return value as NonNullable<Exclude<T, false>>;
    if (Date.now() > end) throw new Error(`Timed out waiting until ${what}`);
  }
}

/** Starts a host as Mindal does and returns the content of its file; an error holds what it said. */
export function startHost(dataDir: string, session: string, request: HostRequest, env: Record<string, string> = {}): Promise<HostFile> {
  const child: ChildProcess = spawn(HOST_PROGRAM, [dataDir, session], {
    detached: true,
    windowsHide: true,
    stdio: 'pipe',
    env: { ...sanitizedEnv(), ...env },
  });
  child.unref();
  let output = '';
  let errors = '';
  child.stdout!.on('data', (data: Buffer) => (output += data.toString()));
  child.stderr!.on('data', (data: Buffer) => (errors += data.toString()));
  child.stdin!.on('error', () => {}); // it ended before it read all: `exit` tells
  child.stdin!.end(JSON.stringify({ cols: 80, rows: 24, ...request }));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`mindal-host ended (${code}): ${errors.trim()}`)));
    child.stdout!.on('end', () => {
      if (output !== '') resolve(JSON.parse(output) as HostFile);
    });
  });
}

/**
 * The same in a process of its own, which starts the host and stays until it is killed: `node` is
 * the program that runs it, Node or an Electron app.
 */
export async function startHostFrom(
  node: string,
  dataDir: string,
  session: string,
  request: HostRequest,
  program = HOST_PROGRAM,
): Promise<{ starter: ChildProcess; file: HostFile }> {
  const script = `const child = require('node:child_process').spawn(${JSON.stringify(program)}, ${JSON.stringify([dataDir, session])}, { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdin.end(${JSON.stringify(JSON.stringify({ cols: 80, rows: 24, ...request }))});
    child.stdout.pipe(process.stdout);
    setInterval(() => {}, 1000);`;
  const env = { ...sanitizedEnv(), ELECTRON_RUN_AS_NODE: '1' };
  const starter = spawn(node, ['-e', script], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  starter.stdout.on('data', (data: Buffer) => (output += data.toString()));
  const file = await until('the host runs', () => output.includes('\n') && (JSON.parse(output) as HostFile));
  return { starter, file };
}

export interface Frame {
  type: number;
  payload: Buffer;
}

export class HostClient {
  /** Every frame that came, in order. */
  readonly frames: Frame[] = [];
  closed = false;
  private received: Buffer[] = [];
  private receivedLength = 0;
  private changed: (() => void)[] = [];
  private lastId = 0;

  private constructor(readonly socket: Socket) {
    socket.on('data', (data: Buffer) => this.take(data));
    socket.on('error', () => {});
    socket.on('close', () => {
      this.closed = true;
      this.wake();
    });
  }

  /** Connects without a HELLO. */
  static async open(file: HostFile): Promise<HostClient> {
    const socket = connect(file.socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new HostClient(socket);
  }

  /** Connects and returns the client with the host's HELLO. */
  static async connect(file: HostFile): Promise<{ client: HostClient; hello: Record<string, any> }> {
    const client = await HostClient.open(file);
    client.send(TO.HELLO, { protocol: 1, token: file.token });
    return { client, hello: json(await client.next(FROM.HELLO)) };
  }

  private take(data: Buffer): void {
    this.received.push(data);
    this.receivedLength += data.length;
    while (this.receivedLength >= 5) {
      if (this.received[0]!.length < 5) this.received = [Buffer.concat(this.received)];
      const end = 5 + this.received[0]!.readUInt32LE(1);
      if (this.receivedLength < end) break;
      const all = this.received.length === 1 ? this.received[0]! : Buffer.concat(this.received);
      this.frames.push({ type: all[0]!, payload: all.subarray(5, end) });
      this.received = [all.subarray(end)];
      this.receivedLength -= end;
    }
    this.wake();
  }

  private wake(): void {
    for (const resolve of this.changed.splice(0)) resolve();
  }

  /** Resolves when the bytes are written, or cannot be any more. */
  sendBytes(bytes: Uint8Array): Promise<void> {
    return new Promise((resolve) => this.socket.write(bytes, () => resolve()));
  }

  send(type: number, content: unknown = {}): Promise<void> {
    const payload = typeof content === 'string' || content instanceof Uint8Array ? Buffer.from(content as string) : Buffer.from(JSON.stringify(content));
    const head = Buffer.alloc(5);
    head[0] = type;
    head.writeUInt32LE(payload.length, 1);
    return this.sendBytes(Buffer.concat([head, payload]));
  }

  input(text: string): void {
    this.send(TO.INPUT, text);
  }

  /** The first frame of that type, from frame number `from` on, for which `check` holds. */
  async next(type: number, check: (frame: Frame) => boolean = () => true, from = 0, timeoutMs = 20_000): Promise<Frame> {
    const end = Date.now() + timeoutMs;
    for (let at = from; ; ) {
      for (; at < this.frames.length; at++) if (this.frames[at]!.type === type && check(this.frames[at]!)) return this.frames[at]!;
      if (this.closed) throw new Error(`The host closed the connection; no frame ${type} came. Output: ${JSON.stringify(this.output().slice(-500))}`);
      const left = end - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for frame ${type}. Output: ${JSON.stringify(this.output().slice(-500))}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.changed.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Asks for SCREEN, HISTORY, TEXT or SYNC; the answer without its id. */
  async ask(type: number, more: object = {}): Promise<Buffer> {
    const id = ++this.lastId;
    const from = this.frames.length;
    this.send(type, { id, ...more });
    const answer = await this.next(ANSWERS[type]!, (frame) => frame.payload.readUInt32LE() === id, from);
    return answer.payload.subarray(4);
  }

  async text(lines?: number): Promise<string> {
    return (await this.ask(TO.TEXT, lines === undefined ? {} : { lines })).toString();
  }

  /** The output that came from frame number `from` on. */
  output(from = 0): string {
    return Buffer.concat(this.frames.slice(from).filter((frame) => frame.type === FROM.OUTPUT).map((frame) => frame.payload)).toString();
  }

  /** Waits until the output that came from frame number `from` on matches; it must be watched. */
  async printed(pattern: RegExp, from = 0): Promise<RegExpExecArray> {
    let match: RegExpExecArray | null = null;
    // Only when something new came: the output may be large.
    await this.next(FROM.OUTPUT, () => (match = pattern.exec(this.output(from))) !== null, from);
    return match!;
  }

  async whenClosed(): Promise<void> {
    await until('the host closed the connection', () => this.closed);
  }

  close(): void {
    this.socket.destroy();
  }
}

export function json(frame: Frame): Record<string, any> {
  return JSON.parse(frame.payload.toString()) as Record<string, any>;
}
