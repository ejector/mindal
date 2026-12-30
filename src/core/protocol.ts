// NDJSON framing and request/response/event messages; re-exports the wire shapes, names and
// error codes of `types.ts`. Shared by the core, the API server, the IPC bridge and the CLI; no
// heavy imports here.
import { EVENTS, isErrorCode, type ErrorPayload, type EventMessage } from './types';

export * from './types';

// ---------------------------------------------------------------------------------------------
// Messages

/** The file in the data folder that holds the socket / pipe path: the API server writes it, the CLI reads it. */
export const SOCKET_PATH_FILE = 'socket-path';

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

export type Message = Request | Response | EventMessage;

/** A plain object (not null, not an array). */
export function isObject(value: unknown): value is Record<string, unknown> {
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

/** The server answered a request with an error. */
export class RemoteError extends Error {
  constructor(readonly payload: ErrorPayload) {
    super(payload.message);
    this.name = 'RemoteError';
  }
}
