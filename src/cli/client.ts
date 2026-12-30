// Socket discovery and the NDJSON client used by the CLI.
// Discovery: `MINDAL_SOCKET` (set in every session) → else `<dataDir>/socket-path`, where the data
// folder is `MINDAL_DATA_DIR` (a relative value resolved against the current folder, like main
// does) or the app's default data folder (Electron's `userData` for the app name `mindal`).
// When nothing listens on `MINDAL_SOCKET` (a session of an earlier run: the pipe name changes per
// run on Windows), the CLI tries `<dataDir>/socket-path` once more before giving up.
// A missing `socket-path`, a missing socket or a refused connection means Mindal is not running.
import { readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  encodeMessage,
  isEventMessage,
  isResponse,
  NdjsonDecoder,
  SOCKET_PATH_FILE,
  type ErrorPayload,
  type EventMessage,
  type Request,
  type Response,
} from '../core/protocol';
import type { EnvVars } from '../core/shell-env';

/** The app's name: Electron's default `userData` is `<appData>/<name>`. */
const APP_NAME = 'mindal';

/** Mindal could not be reached (exit code 4). */
export class NotRunningError extends Error {
  constructor(detail?: string) {
    super(detail ? `Mindal is not running (${detail})` : 'Mindal is not running');
    this.name = 'NotRunningError';
  }
}

/** The server answered a request with an error. */
export class RemoteError extends Error {
  constructor(readonly payload: ErrorPayload) {
    super(payload.message);
    this.name = 'RemoteError';
  }
}

/** The connection broke after it was made (the app quit or crashed mid-request). */
export class ConnectionLostError extends Error {
  constructor() {
    super('The connection to Mindal was lost');
    this.name = 'ConnectionLostError';
  }
}

/**
 * The app's default data folder without Electron: Electron's `appData` per OS plus the app name
 * (macOS `~/Library/Application Support`, Windows `%APPDATA%`, Linux `$XDG_CONFIG_HOME` or
 * `~/.config`).
 */
export function defaultDataDir(platform: NodeJS.Platform = process.platform, env: EnvVars = process.env, home = homedir()): string {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', APP_NAME);
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), APP_NAME);
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), APP_NAME);
}

/** The data folder the CLI talks to: `MINDAL_DATA_DIR` (resolved against `cwd`) or the default. */
export function dataDirFrom(env: EnvVars = process.env, cwd = process.cwd()): string {
  return env.MINDAL_DATA_DIR ? resolve(cwd, env.MINDAL_DATA_DIR) : defaultDataDir(process.platform, env);
}

/** The path in `<dataDir>/socket-path`, or null when the file is missing or empty. */
function socketPathFromFile(env: EnvVars, cwd: string): string | null {
  try {
    const path = readFileSync(join(dataDirFrom(env, cwd), SOCKET_PATH_FILE), 'utf8').trim();
    return path === '' ? null : path;
  } catch {
    return null;
  }
}

/** The socket to connect to; throws `NotRunningError` when there is none to find. */
export function discoverSocket(env: EnvVars = process.env, cwd = process.cwd()): string {
  if (env.MINDAL_SOCKET) return env.MINDAL_SOCKET;
  const path = socketPathFromFile(env, cwd);
  if (path === null) throw new NotRunningError();
  return path;
}

/**
 * Connects to the discovered socket. When that is `MINDAL_SOCKET` and nothing listens there, tries
 * the path in `<dataDir>/socket-path` (if there is one and it differs) before `NotRunningError`.
 */
export async function connectDiscovered(
  env: EnvVars = process.env,
  cwd = process.cwd(),
  connect: (path: string) => Promise<MindalClient> = (path) => MindalClient.connect(path),
): Promise<MindalClient> {
  const first = discoverSocket(env, cwd);
  try {
    return await connect(first);
  } catch (error) {
    if (!(error instanceof NotRunningError) || !env.MINDAL_SOCKET) throw error;
    const fallback = socketPathFromFile(env, cwd);
    if (fallback === null || fallback === first) throw error;
    return connect(fallback);
  }
}

/**
 * Errors of `connect` that mean nothing listens on the socket. ECONNRESET: Mindal went before it
 * accepted the connection (Linux says so).
 */
const NOT_RUNNING_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTSOCK', 'ENOTDIR']);

/** One connection to Mindal: numbered requests answered by id, events to a listener. */
export class MindalClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private onEvent: ((message: EventMessage) => void) | null = null;
  /** Resolves when the connection ends, for whatever reason. */
  readonly closed: Promise<void>;

  private constructor(private readonly socket: Socket) {
    const decoder = new NdjsonDecoder({
      onMessage: (value) => this.receive(value),
      onError: () => {
        // A garbled line from the server: nothing sensible can follow.
        this.socket.destroy();
      },
    });
    socket.on('data', (chunk: Buffer) => decoder.push(chunk));
    this.closed = new Promise((resolveClosed) => {
      socket.on('close', () => {
        for (const { reject } of this.pending.values()) reject(new ConnectionLostError());
        this.pending.clear();
        resolveClosed();
      });
    });
    socket.on('error', () => {
      // `close` follows and rejects what is pending.
    });
  }

  /** Connects to `path`; rejects `NotRunningError` when nothing listens there. */
  static connect(path: string): Promise<MindalClient> {
    return new Promise((resolveClient, reject) => {
      const socket = createConnection(path);
      const onError = (error: NodeJS.ErrnoException): void => {
        socket.destroy();
        reject(error.code && NOT_RUNNING_CODES.has(error.code) ? new NotRunningError() : error);
      };
      socket.once('error', onError);
      socket.once('connect', () => {
        socket.off('error', onError);
        resolveClient(new MindalClient(socket));
      });
    });
  }

  /** Sends a request; resolves its result, rejects `RemoteError` or `ConnectionLostError`. */
  call(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.socket.destroyed) return Promise.reject(new ConnectionLostError());
    const id = this.nextId++;
    const request: Request = params === undefined ? { id, method } : { id, method, params };
    return new Promise((resolveCall, reject) => {
      this.pending.set(id, { resolve: resolveCall, reject });
      this.socket.write(encodeMessage(request));
    });
  }

  /** Subscribes to events (`{workspace?}`); `listener` gets each `{event, data}` in order. */
  async subscribe(params: Record<string, unknown>, listener: (message: EventMessage) => void): Promise<void> {
    this.onEvent = listener;
    await this.call('events.subscribe', params);
  }

  close(): void {
    this.socket.destroy();
  }

  private receive(value: unknown): void {
    if (isEventMessage(value)) {
      this.onEvent?.(value);
      return;
    }
    const id = typeof value === 'object' && value !== null ? (value as { id?: unknown }).id : undefined;
    if (typeof id !== 'number') return;
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    if (!isResponse(value)) {
      // An answer the client cannot read (e.g. an unknown error code): fail the request rather than wait forever.
      waiter.reject(new RemoteError({ code: 'internal', message: 'Malformed response from Mindal' }));
      return;
    }
    const response = value as Response;
    if ('error' in response) waiter.reject(new RemoteError(response.error));
    else waiter.resolve(response.result);
  }
}
