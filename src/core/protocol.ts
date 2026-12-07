// NDJSON framing, request/response/event types, error codes and the wire shapes of the model.
// Shared by the core, the API server, the IPC bridge and the CLI; no heavy imports here.

// ---------------------------------------------------------------------------------------------
// Model shapes (as they appear on the wire and in events)

export type WorkspaceId = string;
export type SessionId = string;

export const STATUS_STATES = ['working', 'blocked', 'done', 'error', 'idle'] as const;
export type StatusState = (typeof STATUS_STATES)[number];

export interface SessionStatus {
  state: StatusState;
  msg: string | null;
  /** Unix time in seconds of the last change. */
  at: number;
}

export interface Workspace {
  id: WorkspaceId;
  name: string;
  cwd: string;
  sessions: SessionId[];
}

export type SessionMode = 'shell' | 'exec';
export type UserInput = 'locked' | 'unlocked';
export type SessionState = 'running' | 'exited';

export interface Session {
  id: SessionId;
  workspace: WorkspaceId;
  name: string;
  cwd: string;
  mode: SessionMode;
  exec: string | null;
  owner: 'user' | SessionId;
  userInput: UserInput;
  state: SessionState;
  exitCode: number | null;
  title: string;
  status: SessionStatus;
}

// ---------------------------------------------------------------------------------------------
// Methods and events

export const METHODS = [
  'workspace.list',
  'workspace.create',
  'workspace.rename',
  'workspace.close',
  'session.list',
  'session.create',
  'session.rename',
  'session.close',
  'session.write',
  'session.press',
  'session.read',
  'session.setStatus',
  'session.setUserInput',
  'session.markSeen',
  'session.wait',
  'events.subscribe',
  'app.ping',
] as const;
export type Method = (typeof METHODS)[number];

export const EVENTS = [
  'workspace.created',
  'workspace.updated',
  'workspace.closed',
  'session.created',
  'session.updated',
  'session.exited',
  'session.closed',
  'session.status',
] as const;
export type EventName = (typeof EVENTS)[number];

/** Events about a workspace carry the workspace, all others the session (full object after the change). */
export type EventData<E extends EventName> = E extends `workspace.${string}` ? Workspace : Session;

/** Longest `timeoutMs` a request accepts (Node's timers run anything longer after 1 ms). */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// ---------------------------------------------------------------------------------------------
// Errors

export const ERROR_CODES = ['invalid_params', 'not_found', 'ambiguous', 'timeout', 'exited', 'internal'] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
}

/** An error with a protocol error code; thrown by the model and the core, sent as `{id, error}`. */
export class MindalError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MindalError';
  }

  toPayload(): ErrorPayload {
    return { code: this.code, message: this.message };
  }
}

/** Any thrown value as an error payload; unknown errors become `internal`. */
export function toErrorPayload(err: unknown): ErrorPayload {
  if (err instanceof MindalError) return err.toPayload();
  const message = err instanceof Error ? err.message : String(err);
  return { code: 'internal', message };
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------
// Messages

export type RequestId = number | string;

export interface Request {
  id: RequestId;
  method: string;
  params?: Record<string, unknown>;
}

export interface SuccessResponse {
  id: RequestId;
  result: unknown;
}

export interface ErrorResponse {
  id: RequestId | null;
  error: ErrorPayload;
}

export type Response = SuccessResponse | ErrorResponse;

/** An event and its data; a union over the event names, so checking `event` narrows `data`. */
export type EventMessage<E extends EventName = EventName> = { [K in E]: { event: K; data: EventData<K> } }[E];

export type Message = Request | Response | EventMessage;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

export function isRequest(value: unknown): value is Request {
  return (
    isObject(value) &&
    isRequestId(value.id) &&
    typeof value.method === 'string' &&
    (value.params === undefined || isObject(value.params))
  );
}

export function isResponse(value: unknown): value is Response {
  if (!isObject(value) || !(isRequestId(value.id) || value.id === null)) return false;
  if ('result' in value) return true;
  return isObject(value.error) && isErrorCode(value.error.code) && typeof value.error.message === 'string';
}

export function isEventMessage(value: unknown): value is EventMessage {
  return (
    isObject(value) &&
    typeof value.event === 'string' &&
    (EVENTS as readonly string[]).includes(value.event) &&
    isObject(value.data)
  );
}

export function isMethod(value: string): value is Method {
  return (METHODS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------
// NDJSON framing

/** The longest line (in bytes, without the newline) a peer may send. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;

/**
 * One message as one line. JSON.stringify never emits a raw newline, so the framing is safe.
 * A `result` of `undefined` (a handler with no return value) is sent as `null`: JSON drops
 * undefined keys, and a response without `result` is not recognized by the peer.
 */
export function encodeMessage(message: Message): string {
  const value = 'result' in message && message.result === undefined ? { ...message, result: null } : message;
  return `${JSON.stringify(value)}\n`;
}

export type DecodeError =
  | { kind: 'invalid_json'; line: string }
  | { kind: 'line_too_long'; bytes: number };

export interface DecoderHandlers {
  onMessage: (value: unknown) => void;
  /** `line_too_long` is fatal: the decoder stops and the connection should be closed. */
  onError: (error: DecodeError) => void;
}

const NEWLINE = 0x0a;

/**
 * Splits a byte stream into newline-delimited JSON values. Works on bytes (a newline byte never
 * occurs inside a multi-byte UTF-8 sequence), skips blank lines, reports invalid JSON per line
 * and stops on a line longer than `maxLineBytes`.
 */
export class NdjsonDecoder {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private failed = false;

  constructor(
    private readonly handlers: DecoderHandlers,
    private readonly maxLineBytes = MAX_LINE_BYTES,
  ) {}

  push(chunk: Buffer | string): void {
    if (this.failed) return;
    let data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    for (;;) {
      const nl = data.indexOf(NEWLINE);
      if (nl < 0) break;
      const lineBytes = this.pendingBytes + nl;
      if (lineBytes > this.maxLineBytes) return this.fail(lineBytes);
      const line = this.pending.length === 0 ? data.subarray(0, nl) : Buffer.concat([...this.pending, data.subarray(0, nl)]);
      this.pending = [];
      this.pendingBytes = 0;
      data = data.subarray(nl + 1);
      this.emitLine(line);
      if (this.failed) return;
    }
    if (data.length > 0) {
      this.pendingBytes += data.length;
      if (this.pendingBytes > this.maxLineBytes) return this.fail(this.pendingBytes);
      this.pending.push(data);
    }
  }

  /** The stream ended: a last line without a trailing newline still counts. */
  end(): void {
    if (this.failed || this.pendingBytes === 0) return;
    const line = Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    this.emitLine(line);
  }

  private emitLine(bytes: Buffer): void {
    const line = bytes.toString('utf8').replace(/\r$/, '');
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.handlers.onError({ kind: 'invalid_json', line: line.length > 200 ? `${line.slice(0, 200)}…` : line });
      return;
    }
    this.handlers.onMessage(value);
  }

  private fail(bytes: number): void {
    this.failed = true;
    this.pending = [];
    this.pendingBytes = 0;
    this.handlers.onError({ kind: 'line_too_long', bytes });
  }
}
