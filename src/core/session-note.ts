// The note that Mindal leaves with a session's process: what the next Mindal has to know of the
// session and neither the process nor `state.json` tells. It is read by later versions for years
// (a process may outlive many updates), so it is small, every field may be missing, and a field that
// makes no sense counts as missing. Fields of another version are kept (`rest`). ARCHITECTURE.md
// lists them, `tests/fixtures/session-note.json` holds a recorded one. No I/O, nothing throws.
import { isClaudeJobId } from './claude-sessions';
import { isClaudeSessionId } from './claude-id';
import { MAX_BAR_MEMO_BYTES, parseBarItems } from './bar';
import { NO_COMMAND, type CommandState } from './command-marks';
import { nameProblem, type KeptFields, type ReopenLine, type RestoreLine } from './model';
import { isObject, STATUS_STATES, type BarItem, type SessionMode, type SessionStatus, type StatusState } from './protocol';

/** Who the session is: for a Mindal whose `state.json` does not know it. */
export interface NotedSession {
  name: string;
  mode: SessionMode;
  exec: string | null;
  shell: string | null;
}

/** A background Claude job whose reports the session shows (`session.route`). */
export interface NotedJob {
  jobId: string;
  claudeSession: string | undefined;
}

export interface SessionNote {
  session: NotedSession | null;
  /** What the Model keeps of a session besides `state.json`. */
  kept: KeptFields;
  /** `kept.restoreLine` does not run: it is the last run's, and still waits to be typed into the new shell (`typeSavedLines`). */
  restoreLineWaits: boolean;
  /** The Claude line of a reopened session that still waits to be typed (`typeReopenLines`). */
  reopenLine: ReopenLine | null;
  /** The running `claude` line, and the one of a Claude that the job control stopped (`core.ts`). */
  claudeLine: RestoreLine | null;
  stoppedClaude: ReopenLine | null;
  /** The kind of job-control line that runs. */
  job: 'foreground' | 'other' | null;
  background: NotedJob | null;
  commands: CommandState;
  /** The shell that runs, and whether it got Mindal's integration. */
  shell: { file: string; integrated: boolean } | null;
  /** The end of the program was shown already; its exit code is null when there never was one. */
  exited: { code: number | null } | null;
  /** The process is to be ended: its session was closed (and maybe reopened since), or Mindal was told to stop the programs. */
  closing: boolean;
  /** Its session was closed (with `closing`), and is not to come back. */
  closed: boolean;
  /** The fields that this version does not know. */
  rest: Record<string, unknown>;
}

type Fields = Record<string, unknown>;

const isText = (value: unknown): value is string => typeof value === 'string';
const fields = (value: unknown): Fields => (isObject(value) ? value : {});
const textOrNull = (value: unknown): string | null => (isText(value) ? value : null);

function lineOrNull(value: unknown): RestoreLine | null {
  const { line, cwd } = fields(value);
  return isText(line) && line !== '' && isText(cwd) && cwd !== '' ? { line, cwd } : null;
}

const statusState = (value: unknown): StatusState | null => STATUS_STATES.find((state) => state === value) ?? null;

function statusOrNull(value: unknown): SessionStatus | null {
  const { state, msg, at } = fields(value);
  const known = statusState(state);
  return known !== null && typeof at === 'number' && Number.isFinite(at) ? { state: known, msg: textOrNull(msg), at } : null;
}

function barItems(value: unknown): BarItem[] {
  if (value === undefined) return [];
  try {
    return parseBarItems(value);
  } catch {
    // Items that only another version draws.
    return [];
  }
}

function sessionOrNull(value: unknown): NotedSession | null {
  const { name, mode, exec, shell } = fields(value);
  if (!isText(name) || nameProblem(name) !== null) return null;
  // Without its command line an exec session cannot be told from a shell.
  if (mode === 'exec' && isText(exec) && exec.trim() !== '') return { name, mode, exec, shell: null };
  return { name, mode: 'shell', exec: null, shell: isText(shell) && shell.trim() !== '' ? shell.trim() : null };
}

function jobOrNull(value: unknown): NotedJob | null {
  const { jobId, claudeSession } = fields(value);
  return isText(jobId) && isClaudeJobId(jobId) ? { jobId: jobId.toLowerCase(), claudeSession: isText(claudeSession) ? claudeSession : undefined } : null;
}

function commandState(value: unknown): CommandState {
  const { running, hasLine, open, line } = fields(value);
  if (open !== true && running !== true) return NO_COMMAND;
  return { running: running === true, hasLine: hasLine === true, open: open === true, line: textOrNull(line), pendingLine: null };
}

const KNOWN = [
  'session', 'status', 'reported', 'keptMsg', 'bar', 'memo', 'userInput', 'restoreLine', 'claudeSession',
  'claudeLine', 'stoppedClaude', 'job', 'background', 'commands', 'shell', 'exited', 'closing',
  // Since these notes were read first: without them nothing waits, and a process that is being ended was not known to be closed.
  'restoreLineWaits', 'reopenLine', 'closed',
];

/** A `claude` line with the session it resumes. */
function claudeLineOrNull(value: unknown): ReopenLine | null {
  const { line, claudeId } = fields(value);
  const known = lineOrNull(line);
  return known && { line: known, claudeId: isClaudeSessionId(claudeId) ? claudeId : null };
}

/** Reads a note as a process gave it back, of whatever version. */
export function parseNote(value: unknown): SessionNote {
  const note = fields(value);
  const shell = fields(note.shell);
  const exited = isObject(note.exited) ? note.exited : null;
  const memo = note.memo ?? undefined;
  const restoreLine = lineOrNull(note.restoreLine);
  return {
    session: sessionOrNull(note.session),
    kept: {
      status: statusOrNull(note.status),
      reported: statusState(note.reported),
      keptMsg: textOrNull(note.keptMsg),
      bar: barItems(note.bar),
      memo: memo !== undefined && Buffer.byteLength(JSON.stringify(memo)) <= MAX_BAR_MEMO_BYTES ? memo : undefined,
      userInput: note.userInput === 'locked' || note.userInput === 'unlocked' ? note.userInput : null,
      restoreLine,
      claudeSession: isClaudeSessionId(note.claudeSession) ? note.claudeSession : null,
    },
    restoreLineWaits: note.restoreLineWaits === true && restoreLine !== null,
    reopenLine: claudeLineOrNull(note.reopenLine),
    claudeLine: lineOrNull(note.claudeLine),
    stoppedClaude: claudeLineOrNull(note.stoppedClaude),
    job: note.job === 'foreground' || note.job === 'other' ? note.job : null,
    background: jobOrNull(note.background),
    commands: commandState(note.commands),
    shell: isText(shell.file) ? { file: shell.file, integrated: shell.integrated === true } : null,
    exited: exited && { code: Number.isSafeInteger(exited.code) ? (exited.code as number) : null },
    closing: note.closing === true,
    closed: note.closing === true && note.closed === true,
    rest: Object.fromEntries(Object.entries(note).filter(([name]) => !KNOWN.includes(name))),
  };
}

/** The note as it is left: without the fields that say nothing. */
export function encodeNote(note: SessionNote): Fields {
  const { kept, commands } = note;
  const { running, hasLine, open, line } = commands;
  const all: Fields = {
    ...note.rest,
    session: note.session,
    ...kept,
    bar: kept.bar.length > 0 ? kept.bar : null,
    claudeLine: note.claudeLine,
    stoppedClaude: note.stoppedClaude,
    job: note.job,
    background: note.background,
    commands: running || open ? { running, hasLine, open, line } : null,
    shell: note.shell,
    exited: note.exited,
    closing: note.closing || null,
    restoreLineWaits: note.restoreLineWaits || null,
    reopenLine: note.reopenLine,
    closed: note.closed || null,
  };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null && value !== undefined));
}

/**
 * The same note without the texts that have no limit, for a process that does not take the whole
 * one: what is shown stays, and a line that ran is not known any more.
 */
export function shortNote(note: SessionNote): Fields {
  const { kept, commands } = note;
  return encodeNote({
    ...note,
    session: null,
    kept: { ...kept, status: kept.status && { ...kept.status, msg: null }, keptMsg: null, restoreLine: null },
    restoreLineWaits: false,
    reopenLine: null,
    claudeLine: null,
    stoppedClaude: null,
    commands: { ...commands, line: null },
    rest: {},
  });
}
