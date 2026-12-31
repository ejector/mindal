// The real `mindal-host` (`out/host/`) as a process, and a client for tests of the host itself: it
// keeps every frame that came and sends whatever a test says, also what makes no sense. Mindal's
// own client is `src/core/host-client.ts`.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { encodeFrame, FrameDecoder, FROM, TO, type Frame, type HostFile, type HostRequest } from '../src/core/host-protocol';
import { HostBackend, spawnHost } from '../src/core/session-backend';
import { sanitizedEnv } from './test-env';

export { FROM, TO, type HostFile };

// From the repository's root, where every test runner starts: Playwright and vitest name the folder
// of a file in different ways.
export const HOST_PROGRAM = resolve('out', 'host', process.platform === 'win32' ? 'mindal-host.exe' : 'mindal-host');

/** The answer to each request. */
const ANSWERS: Record<number, number> = { [TO.SCREEN]: FROM.SCREEN, [TO.HISTORY]: FROM.HISTORY, [TO.TEXT]: FROM.TEXT, [TO.SYNC]: FROM.SYNC };

export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The PID that a program wrote, alone in a text; null when there is none. Never 0 (`Number('')`): that
 * is there for every question, and a signal to it goes to the test's own process group.
 */
export function parsePid(text: string | undefined): number | null {
  const pid = /^\s*\d+\s*$/.test(text ?? '') ? Number(text) : 0;
  return pid > 1 ? pid : null;
}

/** The PID in a file; null while the file is not there or still empty: it is made before it is written. */
export function readPid(file: string): number | null {
  try {
    return parsePid(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function isAlive(pid: number): boolean {
  if (!(pid > 0)) throw new Error(`${pid} is no PID`);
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

/** The backend of a core or a `SessionHost` that a test runs itself. */
export function hostBackend(dataDir: string): HostBackend {
  return new HostBackend({ dataDir, program: HOST_PROGRAM });
}

/** Starts a host as Mindal does, with only a part of a request, and returns the content of its file. */
export function startHost(dataDir: string, session: string, request: Partial<HostRequest>, env: Record<string, string> = {}): Promise<HostFile> {
  return spawnHost(HOST_PROGRAM, dataDir, session, { cols: 80, rows: 24, ...request } as HostRequest, { ...sanitizedEnv(), ...env });
}

/**
 * The same in a process of its own, which starts the host and stays until it is killed: `node` is
 * the program that runs it, Node or an Electron app.
 */
export async function startHostFrom(
  node: string,
  dataDir: string,
  session: string,
  request: Partial<HostRequest>,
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

export class HostClient {
  /** Every frame that came, in order. */
  readonly frames: Frame[] = [];
  closed = false;
  private readonly decoder = new FrameDecoder();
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
    this.decoder.push(data);
    for (let frame = this.decoder.next(); frame; frame = this.decoder.next()) this.frames.push(frame);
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
    return this.sendBytes(encodeFrame(type, typeof content === 'string' || content instanceof Uint8Array ? content : JSON.stringify(content)));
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
