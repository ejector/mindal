// The wire shapes of the model, event names, error codes and `MindalError`. Pure
// TypeScript without Node APIs, so the renderer can use these types too; `protocol.ts` re-exports
// everything here.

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
  /** The session's bar (`session.setBar`): empty when it has none. Never saved. */
  bar: BarItem[];
}

/** The colours a bar item may name; the window maps them to its palette. */
export const BAR_COLORS = ['default', 'dim', 'green', 'yellow', 'red', 'blue'] as const;
export type BarColor = (typeof BAR_COLORS)[number];

/**
 * One item of a session's bar, the line the window draws under the selected session's terminal.
 * Items are drawn back to back on one line; `title` is the item's tooltip.
 * - `text`: the text as it is, spaces kept.
 * - `meter`: a part 0–1 drawn with `▰▱` in `width` cells (1–20, default 6).
 * - `countdown`: the time left to `to` (Unix seconds), counted down every second; `done`
 *   (default `—`) once it is reached.
 * - `separator`: `│` (dim).
 */
export type BarItem =
  | { type: 'text'; text: string; color?: BarColor; title?: string }
  | { type: 'meter'; value: number; width?: number; color?: BarColor; title?: string }
  | { type: 'countdown'; to: number; done?: string; color?: BarColor; title?: string }
  | { type: 'separator' };

// ---------------------------------------------------------------------------------------------
// Events

export const EVENTS = [
  'workspace.created',
  'workspace.updated',
  'workspace.closed',
  'session.created',
  'session.updated',
  'session.exited',
  'session.closed',
  'session.status',
  'session.bar',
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

/** An event and its data; a union over the event names, so checking `event` narrows `data`. */
export type EventMessage<E extends EventName = EventName> = { [K in E]: { event: K; data: EventData<K> } }[E];
