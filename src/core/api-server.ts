// The agent API: a unix socket (Windows: a named pipe) speaking NDJSON. Requests go to the core's
// dispatch; `events.subscribe` streams model events on the same connection and `session.wait`
// waits for an agent-reported status or for the session's exit. Requests on one connection run
// concurrently (a long `session.wait` does not hold up the others).
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Dispatch } from './core';
import type { Model, Params } from './model';
import { writeFileAtomic } from './persistence';
import {
  encodeMessage,
  isRequest,
  MindalError,
  NdjsonDecoder,
  STATUS_STATES,
  toErrorPayload,
  type EventMessage,
  type Message,
  type RequestId,
  type SessionId,
  type StatusState,
  type WorkspaceId,
} from './protocol';

/** File in the data folder that holds the socket / pipe path, for the CLI to find. */
export const SOCKET_PATH_FILE = 'socket-path';
/** Longest unix socket path used in the data folder (macOS allows 104 bytes, Linux 108). */
export const MAX_SOCKET_PATH_BYTES = 100;
/** A connection whose unread output grows past this (an event subscriber that stopped reading) is dropped. */
export const MAX_PENDING_WRITE_BYTES = 16 * 1024 * 1024;
/** How long the stale-socket check waits for an answer before it counts the socket as dead. */
const STALE_CHECK_TIMEOUT_MS = 1000;

/**
 * The socket path for a data folder: `<dataDir>/mindal.sock`, or `/tmp/mindal-<uid>-<hash>.sock`
 * when that is longer than unix sockets allow; on Windows a named pipe with a random name.
 */
export function socketPathFor(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `\\\\.\\pipe\\mindal-${randomBytes(8).toString('hex')}`;
  const inDataDir = join(dataDir, 'mindal.sock');
  if (Buffer.byteLength(inDataDir) <= MAX_SOCKET_PATH_BYTES) return inDataDir;
  const hash = createHash('sha256').update(dataDir).digest('hex').slice(0, 12);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `/tmp/mindal-${uid}-${hash}.sock`;
}

function isPipe(path: string): boolean {
  return path.startsWith('\\\\.\\pipe\\') || path.startsWith('\\\\?\\pipe\\');
}

/** Whether something accepts connections on the socket. */
function socketAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const done = (answers: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answers);
    };
    const timer = setTimeout(() => done(false), STALE_CHECK_TIMEOUT_MS);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Makes the socket path free to listen on: a socket file nobody answers on (left by a crash) is
 * removed; a live one means another Mindal uses this data folder.
 */
async function clearStaleSocket(path: string): Promise<void> {
  if (isPipe(path)) return;
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return; // nothing there
  }
  if (!stat.isSocket()) throw new Error(`Cannot listen on ${path}: the path exists and is not a socket`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`Cannot listen on ${path}: the socket belongs to another user`);
  }
  if (await socketAnswers(path)) throw new Error(`Another Mindal is already running with this data folder (socket ${path})`);
  unlinkSync(path);
}

/** Listens on a unix socket created with mode 0600 (umask around the bind, chmod after it). */
function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    const pipe = isPipe(path);
    // The bind happens synchronously inside `listen` for a path, so the umask covers it.
    const previousUmask = pipe ? undefined : process.umask(0o177);
    try {
      server.listen(path, () => {
        server.off('error', onError);
        resolve();
      });
    } finally {
      if (previousUmask !== undefined) process.umask(previousUmask);
    }
  });
}

/** What the server serves: the core's dispatch for ordinary methods and the Model for events and waits. */
export interface ApiTarget {
  model: Model;
  dispatch: Dispatch;
}

export interface ApiServerOptions {
  /** The data folder: `socket-path` is written there. */
  dataDir: string;
  /** Default: `socketPathFor(dataDir)`. */
  socketPath?: string;
}

/**
 * `{session, workspace?, statuses?, exit?, timeoutMs?}` → `{status}` or `{exitCode}`.
 *
 * - `statuses`: resolves at once if the session's `reported` status (the last `status set` since
 *   the agent's last `write`/`press`; the user opening the session does not clear it) is one of
 *   them, otherwise on the next `status set` that makes it so. If the session exits first, it
 *   rejects `exited`.
 * - `exit: true`: resolves with the exit code at once if the session has exited, otherwise when
 *   it exits.
 *
 * A session closed while waiting rejects `not_found`; `timeoutMs` (none when absent) rejects
 * `timeout`; `signal` cancels the wait (the connection went away).
 */
export function waitForSession(model: Model, params: Params, signal?: AbortSignal): Promise<{ status: StatusState } | { exitCode: number | null }> {
  const session = model.resolveSession(params);
  const id: SessionId = session.id;
  const statuses = parseStatuses(params?.statuses);
  const exit = params?.exit;
  if (exit !== undefined && exit !== null && typeof exit !== 'boolean') throw new MindalError('invalid_params', 'exit must be a boolean');
  const waitExit = exit === true;
  if (waitExit === (statuses !== null)) throw new MindalError('invalid_params', 'Give either statuses or exit: true');
  const timeoutMs = params?.timeoutMs;
  if (timeoutMs !== undefined && timeoutMs !== null && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    throw new MindalError('invalid_params', 'timeoutMs must be a non-negative number');
  }
  const what = statuses ? `status ${statuses.join(' or ')}` : 'exit';

  // Already satisfied (or impossible).
  if (statuses) {
    const reported = model.getReported(id);
    if (reported && statuses.includes(reported)) return Promise.resolve({ status: reported });
    if (session.state === 'exited') return Promise.reject(new MindalError('exited', `Session ${id} has exited before reaching ${what}`));
  } else if (session.state === 'exited') {
    return Promise.resolve({ exitCode: session.exitCode });
  }

  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      unsubscribe();
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      finish();
      reject(signal?.reason instanceof Error ? signal.reason : new MindalError('internal', 'The wait was cancelled'));
    };
    const unsubscribe = model.subscribe((message) => {
      if (message.event.startsWith('workspace.') || message.data.id !== id) return;
      if (message.event === 'session.closed') {
        finish();
        reject(new MindalError('not_found', `Session ${id} was closed`));
      } else if (statuses && message.event === 'session.status') {
        const reported = model.getReported(id);
        if (reported && statuses.includes(reported)) {
          finish();
          resolve({ status: reported });
        }
      } else if (message.event === 'session.exited') {
        finish();
        if (statuses) reject(new MindalError('exited', `Session ${id} has exited before reaching ${what}`));
        else resolve({ exitCode: (message.data as { exitCode: number | null }).exitCode });
      }
    });
    if (typeof timeoutMs === 'number') {
      timer = setTimeout(() => {
        finish();
        reject(new MindalError('timeout', `Timed out after ${formatSeconds(timeoutMs)} waiting for session ${id} to reach ${what}`));
      }, timeoutMs);
    }
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseStatuses(value: unknown): StatusState[] | null {
  if (value === undefined || value === null) return null;
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length === 0) throw new MindalError('invalid_params', 'statuses must be a non-empty list');
  for (const item of list) {
    if (typeof item !== 'string' || !(STATUS_STATES as readonly string[]).includes(item)) {
      throw new MindalError('invalid_params', `statuses must be among: ${STATUS_STATES.join(', ')}`);
    }
  }
  return [...new Set(list as StatusState[])];
}

function formatSeconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(3))} s`;
}

/** Whether an event passes a subscription's workspace filter. */
function inWorkspace(message: EventMessage, workspace: WorkspaceId | null): boolean {
  if (workspace === null) return true;
  return message.event.startsWith('workspace.') ? message.data.id === workspace : (message.data as { workspace: string }).workspace === workspace;
}

class ShuttingDown extends MindalError {
  constructor() {
    super('internal', 'Mindal is shutting down');
  }
}

/** One client connection: its requests, its event subscription and its pending waits. */
class Connection {
  private readonly decoder: NdjsonDecoder;
  private readonly aborter = new AbortController();
  private unsubscribe: (() => void) | null = null;
  private pending = 0;
  private closing = false;

  constructor(
    private readonly socket: Socket,
    private readonly target: Promise<ApiTarget>,
    private readonly onGone: (connection: Connection) => void,
  ) {
    this.decoder = new NdjsonDecoder({
      onMessage: (value) => this.handle(value),
      onError: (error) => {
        if (error.kind === 'invalid_json') {
          this.send({ id: null, error: { code: 'invalid_params', message: `Invalid JSON: ${error.line}` } });
        } else {
          this.send({ id: null, error: { code: 'invalid_params', message: `Line too long (${error.bytes} bytes)` } });
          this.socket.end();
        }
      },
    });
    socket.on('data', (chunk: Buffer) => this.decoder.push(chunk));
    socket.on('end', () => {
      this.decoder.end();
      // The client is done sending; answer what is still running, then close.
      if (this.pending === 0 && this.unsubscribe === null) socket.end();
    });
    socket.on('error', () => {
      // A client that went away (EPIPE, ECONNRESET): the close handler cleans up.
    });
    socket.on('close', () => this.dispose());
  }

  private dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.aborter.abort(new MindalError('internal', 'The connection was closed'));
    this.onGone(this);
  }

  /** The server is closing: pending waits answer `internal`, then the connection ends. */
  shutdown(): void {
    this.closing = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.aborter.abort(new ShuttingDown());
    // Let the error responses go out (the aborts settle in microtasks), then end.
    setImmediate(() => this.socket.end());
  }

  destroy(): void {
    this.socket.destroy();
  }

  private send(message: Message): void {
    if (this.socket.destroyed || !this.socket.writable) return;
    this.socket.write(encodeMessage(message));
    if (this.socket.writableLength > MAX_PENDING_WRITE_BYTES) {
      // A subscriber that stopped reading must not grow main's memory without bound.
      this.socket.destroy();
    }
  }

  private handle(value: unknown): void {
    if (!isRequest(value)) {
      const raw = value as { id?: unknown } | null;
      const id = raw && typeof raw === 'object' && (typeof raw.id === 'string' || typeof raw.id === 'number') ? raw.id : null;
      this.send({ id, error: { code: 'invalid_params', message: 'Invalid request: expected {id, method, params?}' } });
      return;
    }
    const { id, method, params } = value;
    this.pending++;
    void this.run(id, method, params).finally(() => {
      this.pending--;
      if (this.pending === 0 && this.unsubscribe === null && !this.socket.readable && !this.socket.destroyed) this.socket.end();
    });
  }

  private async run(id: RequestId, method: string, params: Params): Promise<void> {
    try {
      const target = await this.target;
      if (this.closing) throw new ShuttingDown();
      if (method === 'events.subscribe') {
        this.subscribe(id, target.model, params);
        return;
      }
      const result = method === 'session.wait' ? await waitForSession(target.model, params, this.aborter.signal) : await target.dispatch(method, params);
      this.send({ id, result });
    } catch (error) {
      // A wait cancelled because the client left has nobody to answer.
      if (this.socket.destroyed) return;
      this.send({ id, error: toErrorPayload(error) });
    }
  }

  /**
   * `{workspace?}`: answers `{subscribed: true}`, then streams `{event, data}` lines. The answer
   * and the listener are set up in the same tick, so no event slips in before the answer. A
   * second subscribe on the same connection replaces the first.
   */
  private subscribe(id: RequestId, model: Model, params: Params): void {
    const wsRef = params?.workspace;
    const workspace = wsRef === undefined || wsRef === null || wsRef === '' ? null : model.resolveWorkspace(wsRef).id;
    this.unsubscribe?.();
    this.send({ id, result: { subscribed: true } });
    this.unsubscribe = model.subscribe((message) => {
      if (inWorkspace(message, workspace)) this.send(message);
    });
  }
}

/**
 * The API server. `listen()` first takes the socket (so a second Mindal on the same data folder
 * fails before it touches the state); requests that arrive before `serve()` wait for it.
 */
export class ApiServer {
  readonly socketPath: string;
  private readonly dataDir: string;
  private readonly server: Server;
  private readonly connections = new Set<Connection>();
  private resolveTarget!: (target: ApiTarget) => void;
  private readonly target: Promise<ApiTarget>;
  private closed: Promise<void> | null = null;

  private constructor(options: ApiServerOptions) {
    this.dataDir = options.dataDir;
    this.socketPath = options.socketPath ?? socketPathFor(options.dataDir);
    this.target = new Promise((resolve) => (this.resolveTarget = resolve));
    // Half-open: a client may end its side after the last request and still get the answers.
    this.server = createServer({ allowHalfOpen: true }, (socket) => {
      const connection = new Connection(socket, this.target, (c) => this.connections.delete(c));
      this.connections.add(connection);
    });
  }

  /** Removes a stale socket, listens (mode 0600) and returns the server. */
  static async listen(options: ApiServerOptions): Promise<ApiServer> {
    const api = new ApiServer(options);
    await clearStaleSocket(api.socketPath);
    await listen(api.server, api.socketPath);
    if (!isPipe(api.socketPath)) chmodSync(api.socketPath, 0o600);
    return api;
  }

  /** Starts answering requests and writes `<dataDir>/socket-path` for the CLI. */
  serve(target: ApiTarget): void {
    this.resolveTarget(target);
    writeFileAtomic(join(this.dataDir, SOCKET_PATH_FILE), `${this.socketPath}\n`);
  }

  /**
   * Stops listening (the socket file goes away), answers pending requests with `internal`
   * "Mindal is shutting down", ends the connections and removes `socket-path`.
   */
  close(): Promise<void> {
    this.closed ??= new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      for (const connection of this.connections) connection.shutdown();
      // Clients that do not close their end are cut off.
      setTimeout(() => {
        for (const connection of this.connections) connection.destroy();
      }, 500).unref();
      this.removeSocketPathFile();
    });
    return this.closed;
  }

  private removeSocketPathFile(): void {
    const file = join(this.dataDir, SOCKET_PATH_FILE);
    try {
      // Another instance may have taken over the data folder meanwhile: only remove our own path.
      if (readFileSync(file, 'utf8').trim() === this.socketPath) rmSync(file, { force: true });
    } catch {
      // Already gone.
    }
  }
}
