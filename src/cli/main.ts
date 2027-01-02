// The `mindal` CLI: argument parsing, command table, --json and exit codes.
//   mindal <noun> <verb> [arguments] [options]
// The parser is hand-written (no dependencies): options are `--name value` or `--name=value`
// after the noun and verb, `--json` and `--help`/`-h` go anywhere, and `--` ends the options
// (so a text starting with `--` can be written). Success prints a short plain result, or the
// result object with `--json`; errors print `mindal: <message>` to stderr, or
// `{"error": {"code", "message"}}` to stdout with `--json`.
// Exit codes: 0 success, 1 error or timeout, 2 invalid arguments, 3 target not found or
// ambiguous, 4 Mindal not running.
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { isId } from '../core/ids';
import { barShown, barText, MAX_BAR_ITEMS, MAX_BAR_TEXT, MAX_BAR_TITLE, parseBarItems } from '../core/bar';
import { barErrorItem, checkedLimits, renderBarTemplate, statusLineLimits, withBarErrors, type BarLimits } from '../core/bar-template';
import { KEY_NAMES, parseKey, unknownKeyMessage } from '../core/keys';
import { BAR_COLORS, encodeMessage, foreignSessionMessage, isObject, MAX_LINE_BYTES, MAX_TIMEOUT_MS, MindalError, STATUS_STATES, type BarItem, type ErrorPayload, type EventMessage, type Session, type SettingsState, type Workspace } from '../core/protocol';
import { parseSettings, readSettingsFileOrThrow, SETTINGS, SETTINGS_FILE, settingsPath, withTerminalTheme, writeSetting } from '../core/settings';
import { showValue } from '../core/settings-table';
import { isUrlTarget, viewerKind, viewerKindError } from '../core/viewer-target';
import { diffProblem, plainDiff } from '../diff-view/diff-text';
import { customizeBar, readBarTemplate } from './bar-template-file';
import { readClaudePlan } from './claude-plan';
import { connectDiscovered, ConnectionLostError, dataDirFrom, MindalClient, NotRunningError, RemoteError } from './client';
import { claudeSessionOf, routeReport } from './report-target';
import type { EnvVars } from '../core/shell-env';
import { setupClaude } from './setup-claude';
import { setupCodex } from './setup-codex';
import skillText from './skill.md?raw';

export const EXIT = { ok: 0, error: 1, usage: 2, notFound: 3, notRunning: 4 } as const;

/** The CLI's error codes: the protocol's, plus `not_running` (Mindal could not be reached). */
export type CliErrorCode = ErrorPayload['code'] | 'not_running';

/** The exit code for an error code: usage 2, not found/ambiguous 3, not running 4, others 1. */
export function exitCodeFor(code: string): number {
  switch (code) {
    case 'invalid_params':
      return EXIT.usage;
    case 'not_found':
    case 'ambiguous':
      return EXIT.notFound;
    case 'not_running':
      return EXIT.notRunning;
    default:
      return EXIT.error;
  }
}

/** Invalid arguments (exit 2). `help` names the command whose help the message points to. */
export class UsageError extends Error {
  /** Whether the parser had seen `--json` (set for errors of `parseArgs`), so the error prints as JSON. */
  json = false;

  constructor(
    message: string,
    readonly help = 'mindal',
  ) {
    super(message);
    this.name = 'UsageError';
  }
}

// ---------------------------------------------------------------------------------------------
// The command table

interface ArgSpec {
  name: string;
  help: string;
  /** The argument may be left out (only the last ones of a command). */
  optional?: boolean;
}

interface OptionSpec {
  name: string;
  /** The value's placeholder; absent for a flag. */
  value?: string;
  help: string;
  required?: boolean;
}

/** What a command prints: `json` with `--json`, else `text` (nothing when null). */
interface Output {
  json: unknown;
  text: string | null;
}

interface Context {
  args: Record<string, string>;
  options: Record<string, string | true | undefined>;
  json: boolean;
  env: EnvVars;
  cwd: string;
  /** Prints one line to stdout (for streaming commands). */
  print: (line: string) => void;
  /** Prints one line to stderr: a note beside the result, which stays alone on stdout. */
  warn: (line: string) => void;
  /**
   * All of stdin as text: empty for a terminal; with `timeoutMs`, what came in by then when stdin
   * has not ended (`bar report` reads the status line JSON, every `status set --hook` the hook's
   * JSON: `session_id`, and `reason` for SessionEnd).
   */
  readStdin: (timeoutMs?: number) => Promise<string>;
  /** Whether stdin is a terminal: nothing is piped in. */
  stdinIsTerminal?: boolean;
  /** Sends a request to Mindal; the connection is made at the first call, after the arguments are checked. */
  call: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  /** The connection (made now if not yet), for streaming commands. */
  connection: () => Promise<MindalClient>;
}

interface Command {
  noun: string;
  verb: string;
  summary: string;
  /** The usage line, when the generated one does not say it well. */
  usage?: string;
  /** Lines shown under the usage in `--help`. */
  details?: string[];
  args: ArgSpec[];
  options: OptionSpec[];
  run: (ctx: Context) => Promise<Output>;
}

const SESSION_ARG: ArgSpec = { name: 's', help: 'the session: its ID, or its name together with --workspace' };
const WORKSPACE_ARG: ArgSpec = { name: 'W', help: 'the workspace: its ID or name' };
const SESSION_WORKSPACE: OptionSpec = { name: 'workspace', value: 'W', help: "the session's workspace (ID or name) when <s> is a name" };
const SESSION_REF_DETAILS = ['Sessions are given explicitly: by ID (s_…), or by name with --workspace <W>.'];

/**
 * The error to throw for a request with `--split-of`: the Model's foreign-workspace error names its
 * parameter (`splitOf`), so it becomes the same message with the option's name; any other error is
 * thrown as it is.
 */
function splitOfError(error: unknown, splitOf: string | undefined, help: string): unknown {
  if (
    splitOf !== undefined &&
    error instanceof RemoteError &&
    error.payload.code === 'invalid_params' &&
    error.message === foreignSessionMessage('splitOf', splitOf)
  ) {
    return new UsageError(foreignSessionMessage('--split-of', splitOf), help);
  }
  return error;
}

/** The live session with the ID `ref`; undefined for a name, no reference or an ID of no session. */
async function sessionById(ctx: Context, ref: string | undefined): Promise<Session | undefined> {
  if (ref === undefined || !isId('s', ref)) return undefined;
  try {
    return (await ctx.call('session.get', { session: ref })) as Session;
  } catch (error) {
    if (error instanceof RemoteError && error.payload.code === 'not_found') return undefined;
    throw error;
  }
}

/** Where `session new` makes the session. */
interface NewSessionWorkspace {
  workspace: string;
  /**
   * Set when `workspace` is the calling session's old one: it was given as `$MINDAL_WORKSPACE_ID`,
   * and the session has moved since. `from` is that workspace's name (undefined once it is closed),
   * `hint` says where the session is now, and without `--split-of` and `--parent` how to create it there.
   */
  left?: { from: string | undefined; hint: string };
}

/**
 * The workspace of `session new`. A running program keeps the `MINDAL_WORKSPACE_ID` it was started
 * with, so after a move of its session to another workspace the variable names the old one. Inside a
 * session, without `--workspace` or with one that is that variable's value, a `--split-of` (else
 * `--parent`) that is a live session's ID gives its workspace; otherwise a given workspace is
 * obeyed, and none given means the calling session's current one. Outside a session `--workspace` is
 * required (`UsageError` before connecting) and taken as given.
 */
async function newSessionWorkspace(ctx: Context, splitOf: string | undefined, parent: string | undefined, help: string): Promise<NewSessionWorkspace> {
  const given = stringOption(ctx, 'workspace');
  const caller = ctx.env.MINDAL_SESSION_ID;
  if (given === undefined && !caller) throw new UsageError('Missing option --workspace <W>', help);
  if (given !== undefined && (!caller || given !== ctx.env.MINDAL_WORKSPACE_ID)) return { workspace: given };
  const named = (await sessionById(ctx, splitOf)) ?? (await sessionById(ctx, parent));
  if (named) return { workspace: named.workspace };
  const calling = await sessionById(ctx, caller);
  if (given === undefined) {
    if (!calling) throw new UsageError(`Missing option --workspace <W> (the calling session ${caller} is not open)`, help);
    return { workspace: calling.workspace };
  }
  if (!calling || calling.workspace === given) return { workspace: given };
  const workspaces = (await ctx.call('workspace.list')) as Workspace[];
  const nameOf = (id: string): string | undefined => workspaces.find((ws) => ws.id === id)?.name;
  const now = nameOf(calling.workspace) ?? calling.workspace;
  // A session given by name is looked up in the workspace: without --workspace it would be another one, or none.
  const advice = splitOf === undefined && parent === undefined ? ' (leave out --workspace to create it there)' : '';
  return { workspace: given, left: { from: nameOf(given), hint: `this session is now in "${now}"${advice}` } };
}

/** `{session, workspace?}` for the request. */
function sessionRef(ctx: Context): Record<string, unknown> {
  const ref: Record<string, unknown> = { session: ctx.args.s };
  if (typeof ctx.options.workspace === 'string') ref.workspace = ctx.options.workspace;
  return ref;
}

function stringOption(ctx: Context, name: string): string | undefined {
  const value = ctx.options[name];
  return typeof value === 'string' ? value : undefined;
}

/** The longest `--timeout` in whole seconds (the protocol's cap is in milliseconds). */
const MAX_TIMEOUT_SECONDS = Math.floor(MAX_TIMEOUT_MS / 1000);

/** `--timeout <seconds>` in milliseconds. */
function timeoutMs(ctx: Context, help: string): number | undefined {
  const value = stringOption(ctx, 'timeout');
  if (value === undefined) return undefined;
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(value)) throw new UsageError(`--timeout must be a number of seconds: ${value}`, help);
  const ms = Math.round(Number(value) * 1000);
  if (!Number.isFinite(ms) || ms > MAX_TIMEOUT_SECONDS * 1000) throw new UsageError(`--timeout must be at most ${MAX_TIMEOUT_SECONDS} seconds: ${value}`, help);
  return ms;
}

/** What `view open` asks for: `view.open`'s parameters but the session. */
export interface ViewTarget {
  target: string;
  js: boolean;
  line?: number;
  column?: number;
}

/** What `--line` takes: `<line>[:<column>]`, whole numbers from 1. */
const POSITION = /^0*([1-9]\d{0,14})(?::0*([1-9]\d{0,14}))?$/;

/**
 * The target, `js` and position of `view open`, checked before connecting (`UsageError` otherwise):
 * a URL (`<scheme>://…`) must be http(s); anything else is a path, made absolute against `cwd`, of a
 * file that exists (the core tells whether it is text); `--js` goes with an HTML file only,
 * `--line <n>[:<column>]` with a text file only. The path is taken literally: a missing `a.ts:42`
 * next to an `a.ts` gets a hint.
 */
export function viewTarget(given: string, js: boolean, cwd: string, line?: string): ViewTarget {
  const help = 'mindal view open';
  if (given.trim() === '') throw new UsageError('<target> needs a file or a URL', help);
  const url = isUrlTarget(given);
  const target = url ? given : resolve(cwd, given);
  const kind = viewerKind(target);
  if (url && kind === null) throw new UsageError(viewerKindError(given), help);
  if (js && kind !== 'html') throw new UsageError('--js applies to HTML files only', help);
  const position = line === undefined ? null : POSITION.exec(line);
  if (line !== undefined && !position) throw new UsageError(`--line must be <line> or <line>:<column>, whole numbers from 1: ${line}`, help);
  if (position && kind !== null) throw new UsageError('--line applies to text files only, not to markdown, HTML and URLs', help);
  if (!url) {
    const isFile = isFileAt(target);
    if (isFile === null) throw new UsageError(`File not found: ${target}${positionHint(given, cwd)}`, help);
    if (!isFile) throw new UsageError(`Not a file: ${target}`, help);
  }
  return { target, js, ...(position && { line: Number(position[1]) }), ...(position?.[2] && { column: Number(position[2]) }) };
}

const VIEW_DIFF_HELP = 'mindal view diff';

/** The diff `view diff` shows, made plain; a text the page cannot show is a `UsageError` that says what to do. */
export function diffToShow(input: string): string {
  const diff = plainDiff(input);
  const problem = diffProblem(diff);
  if (problem !== null) throw new UsageError(problem, VIEW_DIFF_HELP);
  return diff;
}

/** Refuses a request that is too long for one message to Mindal: JSON makes a diff longer than it is. */
function checkDiffRequest(params: Record<string, unknown>): void {
  const bytes = Buffer.byteLength(encodeMessage({ id: 1, method: 'view.diff', params }));
  if (bytes <= MAX_LINE_BYTES) return;
  const megabytes = (size: number): string => (size / 1024 / 1024).toFixed(1);
  throw new UsageError(
    `the diff is too large: ${megabytes(bytes)} MB of at most ${megabytes(MAX_LINE_BYTES)} MB. ` +
      'Show a part of it by naming paths after the base of the command in mindal view diff --help (-- src), ' +
      "or leave large generated files out (-- . ':!package-lock.json').",
    VIEW_DIFF_HELP,
  );
}

/** Whether a path is a regular file; null when nothing is there. */
function isFileAt(path: string): boolean | null {
  try {
    return statSync(path).isFile();
  } catch {
    return null;
  }
}

/** For a missing `<file>:<line>[:<column>]` whose file exists: how to open it, else ''. */
function positionHint(given: string, cwd: string): string {
  const [, file, line] = /^(.+?):(\d+(?::\d+)?)$/.exec(given) ?? [];
  if (!file || !line || !isFileAt(resolve(cwd, file))) return '';
  return viewerKind(file) === null && POSITION.test(line) ? ` (to open ${file} at that line: ${file} --line ${line})` : ` (open ${file} without the position)`;
}

function silent(json: unknown): Output {
  return { json, text: null };
}

/** The `--to` / `--before` / `--after` options of a move command (exactly one, checked here). */
const MOVE_OPTIONS: OptionSpec[] = [
  { name: 'to', value: 'N|last', help: 'the final 1-based position (a whole number from 1, or `last`)' },
  { name: 'before', value: 'X', help: 'place it just before this one (the same kind, ID or name)' },
  { name: 'after', value: 'X', help: 'place it just after this one (the same kind, ID or name)' },
];
const MOVE_DETAILS = [
  'Give exactly one of --to, --before and --after. --to is the position the item has after the',
  'move (1 is the first). Prefer --before/--after to `list` + --to: the order can change between calls.',
];
/** `session move`'s options: its `--to` counts the session's siblings, not its `position`. */
const SESSION_MOVE_OPTIONS: OptionSpec[] = [
  { name: 'to-workspace', value: 'W', help: 'move it to this workspace (ID or name), last or at the place --to, --before or --after gives there' },
  { name: 'to', value: 'N|last', help: 'the final 1-based place among its siblings (a whole number from 1, or `last`)' },
  ...MOVE_OPTIONS.filter((option) => option.name !== 'to'),
];

/** The position part of a move request: `{to}`, `{before}` or `{after}`; a usage error for none, several or a bad `--to`. */
function moveTarget(ctx: Context, help: string): Record<string, unknown> {
  const given = (['to', 'before', 'after'] as const).filter((name) => ctx.options[name] !== undefined);
  if (given.length !== 1) throw new UsageError('Give exactly one of --to, --before and --after', help);
  const name = given[0]!;
  const value = stringOption(ctx, name);
  if (value === undefined || value === '') throw new UsageError(`--${name} needs a value`, help);
  if (name !== 'to') return { [name]: value };
  if (value === 'last') return { to: 'last' };
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(`--to must be a whole number from 1, or last: ${value}`, help);
  }
  return { to: Number(value) };
}

/** `session move`'s target: as `moveTarget`, but with `--to-workspace` the position may be left out. */
function sessionMoveTarget(ctx: Context): Record<string, unknown> {
  const help = 'mindal session move';
  const toWorkspace = stringOption(ctx, 'to-workspace');
  const places = MOVE_OPTIONS.filter((option) => ctx.options[option.name] !== undefined).length;
  if (toWorkspace === undefined) {
    if (places === 0) throw new UsageError('Give --to-workspace, or exactly one of --to, --before and --after', help);
    return moveTarget(ctx, help);
  }
  if (toWorkspace.trim() === '') throw new UsageError('--to-workspace needs a workspace', help);
  if (places > 1) throw new UsageError('Give at most one of --to, --before and --after', help);
  return { toWorkspace, ...(places === 1 ? moveTarget(ctx, help) : {}) };
}

/** Each object with its 1-based `position` in its group (`group` says which one). */
function withPositions<T>(items: T[], group: (item: T) => string): Array<T & { position: number }> {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const key = group(item);
    const position = (counts.get(key) ?? 0) + 1;
    counts.set(key, position);
    return { ...item, position };
  });
}

/**
 * Rows as columns separated by two spaces (the last column is not padded); control characters
 * in cells (line breaks, tabs, escapes: C0, DEL and C1) become spaces, so an agent's status
 * message cannot write a terminal sequence into the reader's terminal.
 */
export function formatTable(table: string[][]): string {
  const rows = table.map((row) => row.map((cell) => cell.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')));
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join('  ').trimEnd()).join('\n');
}

export function formatWorkspaces(workspaces: Workspace[]): string | null {
  if (workspaces.length === 0) return null;
  return formatTable([['ID', 'NAME', 'SESSIONS', 'CWD'], ...workspaces.map((ws) => [ws.id, ws.name, String(ws.sessions.length), ws.cwd])]);
}

export function formatSessions(sessions: Session[], workspaceNames: Map<string, string>): string | null {
  if (sessions.length === 0) return null;
  const rows = sessions.map((s) => [
    s.id,
    workspaceNames.get(s.workspace) ?? s.workspace,
    s.name,
    s.state === 'exited' ? (s.exitCode === null ? 'exited' : `exited ${s.exitCode}`) : 'running',
    s.status.msg ? `${s.status.state}: ${s.status.msg}` : s.status.state,
    s.title,
  ]);
  return formatTable([['ID', 'WORKSPACE', 'NAME', 'STATE', 'STATUS', 'TITLE'], ...rows]);
}

/** Throws a `UsageError` unless `status` is a known status. */
function checkStatus(status: string, help: string): void {
  if (!(STATUS_STATES as readonly string[]).includes(status)) {
    throw new UsageError(`Unknown status: ${status} (one of: ${STATUS_STATES.join(', ')})`, help);
  }
}

/** Splits `--status a,b` into a list of known statuses. */
export function parseStatusList(value: string, help = 'mindal session wait'): string[] {
  const list = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (list.length === 0) throw new UsageError('--status needs at least one status', help);
  for (const status of list) checkStatus(status, help);
  return list;
}

/**
 * `bar set --items <json>`: the JSON value, checked to be an array before connecting (Mindal
 * checks the items themselves and names a bad one).
 */
export function parseItemsOption(value: string, help = 'mindal bar set'): unknown[] {
  let items: unknown;
  try {
    items = JSON.parse(value);
  } catch (error) {
    throw new UsageError(`--items is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, help);
  }
  if (!Array.isArray(items)) throw new UsageError('--items must be a JSON array of items, e.g. \'[{"type": "text", "text": "hi"}]\'', help);
  return items;
}

/** How long every `status set --hook` waits for the hook's JSON on stdin (read for every state). */
export const HOOK_INPUT_TIMEOUT_MS = 500;

/**
 * A hook's JSON object parsed from its stdin `text`; undefined when it is not a JSON object.
 * `status set --hook` parses its stdin once (PostToolUse's JSON holds the tool's whole response)
 * and hands the result to every check.
 */
export function hookObject(text: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isObject(value) ? value : undefined;
}

/**
 * Whether the SessionEnd hook's JSON (as `hookObject` gave it) says `/clear` ended the Claude
 * session (`reason: "clear"`): the same Claude goes on, so its bar stays. No JSON object does not.
 */
export function sessionEndKeepsBar(hook: Record<string, unknown> | undefined): boolean {
  return hook?.reason === 'clear';
}

/**
 * Whether the hook's JSON (as `hookObject` gave it) is the UserPromptSubmit hook's
 * (`hook_event_name`): a new prompt starts a new turn, so its `working` report keeps no message
 * from the last one. No JSON object is not.
 */
export function isPromptSubmit(hook: Record<string, unknown> | undefined): boolean {
  return hook?.hook_event_name === 'UserPromptSubmit';
}

/**
 * Whether the Stop hook's JSON (as `hookObject` gave it) says that the turn leaves background
 * shells and nothing else running (`background_tasks`, a `type` per entry): Claude Code goes on
 * stating `working` then, though the turn is over. A subagent or any other task goes on with it.
 */
export function leavesOnlyShells(hook: Record<string, unknown> | undefined): boolean {
  const tasks = hook?.background_tasks;
  return Array.isArray(tasks) && tasks.length > 0 && tasks.every((task: unknown) => isObject(task) && task.type === 'shell');
}

/**
 * Whether the hook's JSON (as `hookObject` gave it) comes from a Codex run without a transcript
 * (`"transcript_path": null`): Codex's internal threads (e.g. memory consolidation), which send
 * prompt and tool events but no `Stop`, so their reports would leave a session working, and a
 * user's `--ephemeral` run. `status set --hook` reports nothing for such a JSON, whatever the
 * state. A missing `transcript_path` or no JSON object is not.
 */
export function isEphemeralHook(hook: Record<string, unknown> | undefined): boolean {
  return hook !== undefined && hook.transcript_path === null;
}

/**
 * The limit windows a report draws and remembers (`memo.limits` of its `session.setBar`): the
 * status line's (`rate_limits`), and a window it lacks taken from `previous`, the session's last
 * report's windows read through the same checks (anything else in it is ignored). A previous
 * window is kept only with a reset time: one without could never be aged out by an estimate, so
 * it would show its old percentage for ever.
 */
export function reportedLimits(statusLine: unknown, previous?: unknown): BarLimits {
  const kept: BarLimits = {};
  const checked = checkedLimits(previous);
  if (checked.fiveHour?.resetsAt !== undefined) kept.fiveHour = checked.fiveHour;
  if (checked.sevenDay?.resetsAt !== undefined) kept.sevenDay = checked.sevenDay;
  return { ...kept, ...statusLineLimits(statusLine) };
}

/**
 * `bar report`'s items for a status line JSON: the plan of the Claude Code whose environment is
 * `env` (picked from this report alone), the bar template of the data folder (`<dataDir>/bar.txt`,
 * else the default) filled in at `now` (Unix seconds) with `limits` (`reportedLimits`: the same
 * value the report remembers; by default the status line's alone), checked as the Model checks
 * them. A result the Model would refuse becomes one red item, so the bar shows the mistake instead
 * of keeping stale items.
 */
export function reportedBarItems(
  env: EnvVars,
  cwd: string,
  statusLine: unknown,
  now: number,
  limits: BarLimits = reportedLimits(statusLine),
): BarItem[] {
  const plan = readClaudePlan(env, statusLine, cwd);
  const template = readBarTemplate(dataDirFrom(env, cwd));
  const items = withBarErrors(template.errors, renderBarTemplate(template.text, { statusLine, plan, limits }, now));
  try {
    return parseBarItems(items);
  } catch (error) {
    return [barErrorItem('bar: invalid items', error instanceof Error ? error.message : String(error))];
  }
}

/**
 * Runs one routed session's update of a background report: a session that exited or closed
 * between `session.route` and the update (`exited`, `not_found`) is skipped, so the other routed
 * sessions still get the report. Any other error, and every error of a report that is not
 * background, is thrown.
 */
async function skipGoneRouted(background: boolean, update: () => Promise<void>): Promise<void> {
  try {
    await update();
  } catch (error) {
    const code = error instanceof RemoteError ? error.payload.code : error instanceof MindalError ? error.code : undefined;
    if (background !== true || (code !== 'exited' && code !== 'not_found')) throw error;
  }
}

/** The width of the longest setting key, for the settings' listings. */
const KEY_WIDTH = Math.max(...SETTINGS.map((spec) => spec.key.length));

export const COMMANDS: Command[] = [
  {
    noun: 'workspace',
    verb: 'list',
    summary: 'List the workspaces',
    args: [],
    options: [],
    run: async (ctx) => {
      const workspaces = (await ctx.call('workspace.list')) as Workspace[];
      return { json: workspaces.map((ws, i) => ({ ...ws, position: i + 1 })), text: formatWorkspaces(workspaces) };
    },
  },
  {
    noun: 'workspace',
    verb: 'new',
    summary: 'Create a workspace and print its ID',
    args: [{ name: 'name', help: 'the name of the new workspace' }],
    options: [{ name: 'cwd', value: 'dir', help: "the workspace's folder (default: the current folder)" }],
    run: async (ctx) => {
      const cwd = resolve(ctx.cwd, stringOption(ctx, 'cwd') ?? '.');
      const ws = (await ctx.call('workspace.create', { name: ctx.args.name, cwd })) as Workspace;
      return { json: ws, text: ws.id };
    },
  },
  {
    noun: 'workspace',
    verb: 'rename',
    summary: 'Rename a workspace',
    args: [WORKSPACE_ARG, { name: 'name', help: 'the new name' }],
    options: [],
    run: async (ctx) => silent(await ctx.call('workspace.rename', { workspace: ctx.args.W, name: ctx.args.name })),
  },
  {
    noun: 'workspace',
    verb: 'move',
    summary: 'Move a workspace to another place in the list',
    details: MOVE_DETAILS,
    args: [WORKSPACE_ARG],
    options: MOVE_OPTIONS,
    run: async (ctx) =>
      silent(await ctx.call('workspace.move', { workspace: ctx.args.W, ...moveTarget(ctx, 'mindal workspace move') })),
  },
  {
    noun: 'workspace',
    verb: 'close',
    summary: 'Close a workspace and all its sessions',
    args: [WORKSPACE_ARG],
    options: [],
    run: async (ctx) => silent(await ctx.call('workspace.close', { workspace: ctx.args.W })),
  },
  {
    noun: 'session',
    verb: 'list',
    summary: 'List the sessions with their statuses',
    args: [],
    options: [{ name: 'workspace', value: 'W', help: 'only the sessions of this workspace (ID or name)' }],
    run: async (ctx) => {
      const workspace = stringOption(ctx, 'workspace');
      const sessions = (await ctx.call('session.list', workspace === undefined ? {} : { workspace })) as Session[];
      if (ctx.json) return { json: withPositions(sessions, (s) => s.workspace), text: null };
      const workspaces = (await ctx.call('workspace.list')) as Workspace[];
      return { json: sessions, text: formatSessions(sessions, new Map(workspaces.map((ws) => [ws.id, ws.name]))) };
    },
  },
  {
    noun: 'session',
    verb: 'new',
    summary: 'Create a session and print its ID',
    usage:
      'mindal session new [--workspace <W>] [--name <name>] [--cwd <dir>] [--exec <command> | --shell <shell>] [--parent <s> | --top] [--split-of <s>] [--json]',
    details: [
      'The session runs a shell, or the program of --exec instead of a shell.',
      'Inside a Mindal session --workspace may be left out: the new session goes to the workspace of',
      'the --split-of session (else the --parent session) when that is given by ID, else to the one',
      'the calling session is in now. Outside a session --workspace is required.',
      '$MINDAL_WORKSPACE_ID is the workspace the calling session started in: after a `session move',
      '--to-workspace` it still names the old one. Given as --workspace it is obeyed, with a note on',
      'stderr, unless --split-of or --parent names a session by ID: then that one says the workspace.',
      'The shell is the terminal.shell setting (`mindal settings`; your login shell by default),',
      'or the shell of --shell: default (the login shell; PowerShell on Windows), pwsh, powershell,',
      "cmd, git-bash, wsl (the last four only on Windows), or a shell's path or command line",
      '(e.g. /bin/zsh, fish, "bash --noprofile"). A name without a folder is looked up on the PATH;',
      'a program without arguments starts as a login shell on macOS and Linux. A --shell that cannot',
      'be found is an error and no session is made. A session given --shell keeps that shell (also',
      'after a restart or a reopen); one without it follows the setting.',
      'A --split-of session without --shell gets the --shell of the session it splits, if it had one;',
      'if that shell is no longer found, it starts the default shell with a notice (as a saved one does).',
      'Created from inside a Mindal session, the new session belongs to the calling session',
      'and its keyboard input is locked until the user unlocks it (except a --split-of session',
      'without --parent/--top; see below).',
      'It is shown under its parent: by default the calling session when that is in the same',
      'workspace (else it is a top-level session); --parent names another parent in that workspace,',
      '--top makes a top-level session. Give at most one of --parent and --top.',
      '--split-of shows it side by side with a session of the workspace: right after that session in',
      'its split, or in a new split of the two. The window shows the new pane at once only when that',
      'session is the selected one or a pane of the split shown; the selected session and the focus',
      'stay as they are. `mindal session unsplit` takes a session out again.',
      "Without --parent and --top, a --split-of session goes where the window's Split Session puts",
      "it: under that session's parent (top-level when that session is), right after that session",
      'and its children. It belongs to the session it is shown under, or to the user when it is',
      'top-level (input unlocked): to the calling session only when the session it splits is the',
      "calling session's child. With --parent or --top it is placed and owned as without --split-of.",
    ],
    args: [],
    options: [
      { name: 'workspace', value: 'W', help: 'the workspace to create the session in (ID or name; required outside a Mindal session, see above for the default inside one)' },
      { name: 'name', value: 'name', help: 'the session name, unused in the workspace (default: shell, or the program name; -2, -3 … when taken)' },
      { name: 'cwd', value: 'dir', help: "the folder to start in (default: the workspace's folder)" },
      { name: 'exec', value: 'command', help: 'run this command line instead of a shell' },
      { name: 'shell', value: 'shell', help: "run this shell instead of the terminal.shell setting: default, pwsh, powershell, cmd, git-bash, wsl, or a shell's path or command line" },
      { name: 'parent', value: 's', help: 'show it under this session of the workspace (ID or name; default: the calling session; with --split-of, the parent of the --split-of session (top-level when it is top-level))' },
      { name: 'top', help: 'make a top-level session, also when called from inside a session' },
      { name: 'split-of', value: 's', help: 'show it in a split, right after this session of the workspace (ID or name)' },
    ],
    run: async (ctx) => {
      const help = 'mindal session new';
      const params: Record<string, unknown> = {};
      const name = stringOption(ctx, 'name');
      const cwd = stringOption(ctx, 'cwd');
      const exec = stringOption(ctx, 'exec');
      const shell = stringOption(ctx, 'shell');
      if (shell !== undefined && exec !== undefined) throw new UsageError('Give either --exec or --shell, not both', help);
      if (shell !== undefined && shell.trim() === '') throw new UsageError('--shell needs a shell', help);
      const parent = stringOption(ctx, 'parent');
      const top = ctx.options.top === true;
      if (parent !== undefined && top) throw new UsageError('Give either --parent or --top, not both', help);
      if (parent === '') throw new UsageError('--parent needs a session', help);
      const splitOf = stringOption(ctx, 'split-of');
      if (splitOf === '') throw new UsageError('--split-of needs a session', help);
      if (splitOf !== undefined) params.splitOf = splitOf;
      if (name !== undefined) params.name = name;
      if (cwd !== undefined) params.cwd = resolve(ctx.cwd, cwd);
      if (exec !== undefined) params.exec = exec;
      if (shell !== undefined) params.shell = shell;
      if (ctx.env.MINDAL_SESSION_ID) params.owner = ctx.env.MINDAL_SESSION_ID;
      const { workspace, left } = await newSessionWorkspace(ctx, splitOf, parent, help);
      params.workspace = workspace;
      let session: Session;
      try {
        if (top) params.top = true;
        else if (parent !== undefined) {
          // Looked up in the workspace: an unknown parent, or one of another workspace, is not found (exit 3).
          params.parent = ((await ctx.call('session.get', { session: parent, workspace })) as Session).id;
        } else if (ctx.env.MINDAL_SESSION_ID && splitOf === undefined) {
          // A split helper alone is placed by the Model, as the window's split of that session.
          params.parent = ctx.env.MINDAL_SESSION_ID;
        }
        session = (await ctx.call('session.create', params)) as Session;
      } catch (error) {
        // The old workspace is closed, so it was not found: say where the calling session is.
        if (left && left.from === undefined && error instanceof RemoteError && error.payload.code === 'not_found') {
          throw new RemoteError({ ...error.payload, message: `${error.message}; ${left.hint}` });
        }
        throw splitOfError(error, splitOf, help);
      }
      if (left) ctx.warn(`Note: created in "${left.from ?? workspace}"; ${left.hint}`);
      return { json: session, text: session.id };
    },
  },
  {
    noun: 'session',
    verb: 'read',
    summary: "Print a session's screen and history as text",
    details: SESSION_REF_DETAILS,
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE, { name: 'lines', value: 'N', help: 'only the last N lines' }],
    run: async (ctx) => {
      const params = sessionRef(ctx);
      const lines = stringOption(ctx, 'lines');
      if (lines !== undefined) {
        if (!/^[1-9]\d*$/.test(lines)) throw new UsageError(`--lines must be a positive whole number: ${lines}`, 'mindal session read');
        params.lines = Number(lines);
      }
      const result = (await ctx.call('session.read', params)) as { text: string };
      return { json: result, text: result.text === '' ? null : result.text };
    },
  },
  {
    noun: 'session',
    verb: 'write',
    summary: 'Type text into a session (does not press Enter)',
    details: [
      'The text is typed as from a keyboard. It does NOT press Enter: run',
      '`mindal session press <s> enter` next to run a command or send a message.',
      'A new shell session gets the text once its first prompt is shown, or once its output goes',
      'quiet for a shell without Mindal\'s integration (cmd, wsl, sh, …); it fails with a timeout',
      'otherwise. A running program gets it at once. Multi-line text is sent as a bracketed',
      'paste when the program supports it. Put -- before a text that starts with -: an',
      "option word (-h, --help, --json, …) is taken as that option otherwise, e.g.",
      "`mindal session write <s> -- '--help'`.",
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG, { name: 'text', help: 'the text to type' }],
    options: [SESSION_WORKSPACE, { name: 'timeout', value: 'seconds', help: 'how long to wait for a new shell to be ready (default: 10)' }],
    run: async (ctx) => {
      const params = { ...sessionRef(ctx), text: ctx.args.text };
      const timeout = timeoutMs(ctx, 'mindal session write');
      return silent(await ctx.call('session.write', timeout === undefined ? params : { ...params, timeoutMs: timeout }));
    },
  },
  {
    noun: 'session',
    verb: 'press',
    summary: 'Press a key in a session',
    details: [`Keys: ${KEY_NAMES.join(', ')},`, 'ctrl+<letter> (e.g. ctrl+c).', ...SESSION_REF_DETAILS],
    args: [SESSION_ARG, { name: 'key', help: 'the key to press' }],
    options: [SESSION_WORKSPACE],
    run: async (ctx) => {
      if (parseKey(ctx.args.key!) === null) throw new UsageError(unknownKeyMessage(ctx.args.key!), 'mindal session press');
      return silent(await ctx.call('session.press', { ...sessionRef(ctx), key: ctx.args.key }));
    },
  },
  {
    noun: 'session',
    verb: 'wait',
    summary: "Wait for a session's status or for its program to exit",
    usage: 'mindal session wait <s> (--status <list> | --exit) [--workspace <W>] [--timeout <seconds>] [--json]',
    details: [
      'Give exactly one of --status and --exit.',
      '--status returns at once if the status was already reported since the last write/press',
      'into the session, else when its agent next reports one of the statuses; it prints the one',
      'reached. `idle` is a turn the user stopped or an agent that ended, not an agent that is only',
      'starting.',
      '--exit waits until the program (or shell) exits and prints its exit code (`unknown` when',
      'the app was restarted while it ran); the CLI itself then exits with 0.',
      'Exits with 1 on a timeout.',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [
      SESSION_WORKSPACE,
      { name: 'status', value: 'list', help: `one status or a comma-separated list (${STATUS_STATES.join(', ')}), e.g. done,blocked,error,idle` },
      { name: 'exit', help: 'wait for the session to exit' },
      { name: 'timeout', value: 'seconds', help: 'give up after this many seconds (default: wait forever)' },
    ],
    run: async (ctx) => {
      const help = 'mindal session wait';
      const status = stringOption(ctx, 'status');
      const exit = ctx.options.exit === true;
      if ((status !== undefined) === exit) throw new UsageError('Give either --status <list> or --exit', help);
      const params: Record<string, unknown> = sessionRef(ctx);
      if (status !== undefined) params.statuses = parseStatusList(status, help);
      else params.exit = true;
      const timeout = timeoutMs(ctx, help);
      if (timeout !== undefined) params.timeoutMs = timeout;
      const result = (await ctx.call('session.wait', params)) as { status: string } | { exitCode: number | null };
      if ('status' in result) return { json: result, text: result.status };
      return { json: result, text: result.exitCode === null ? 'unknown' : String(result.exitCode) };
    },
  },
  {
    noun: 'session',
    verb: 'rename',
    summary: 'Rename a session',
    details: SESSION_REF_DETAILS,
    args: [SESSION_ARG, { name: 'name', help: 'the new name (unique in the workspace)' }],
    options: [SESSION_WORKSPACE],
    run: async (ctx) => silent(await ctx.call('session.rename', { ...sessionRef(ctx), name: ctx.args.name })),
  },
  {
    noun: 'session',
    verb: 'move',
    summary: 'Move a session to another place among its siblings, or to another workspace',
    usage: 'mindal session move <s> [--workspace <W>] [--to-workspace <W>] [--to <N|last> | --before <X> | --after <X>] [--json]',
    details: [
      'Without --to-workspace give exactly one of --to, --before and --after: the session moves among',
      'its siblings (the sessions with the same parent; for a top-level session, the top-level',
      'sessions) and takes its descendants along. --to is always its place among its siblings after',
      'the move (1 is the first), not the `position` that `session list --json` shows (the place in',
      "the workspace's whole list, children included): the two are equal only in a workspace without",
      'children.',
      '--before/--after must name a sibling (exit 2 otherwise); given by name, they are looked up in',
      "the session's workspace (not_found otherwise). Prefer --before/--after to `list` + --to: the",
      'order can change between calls.',
      '--to-workspace moves the session, with its descendants, to another workspace while its program',
      'keeps running: ID, folder, status, owner and input lock stay. It becomes a top-level session',
      'there: last, or at --to N|last, --before X or --after X (at most one) among the top-level',
      'sessions of that workspace, where a name X is looked up. An X that is not a top-level session',
      'of it is an error (exit 2), an unknown one too (exit 3); nothing moves then. --workspace still',
      'says only where the name <s> is looked up. A split goes along when all its sessions move;',
      'otherwise the moved ones leave it.',
      "When --to-workspace names the session's own workspace, nothing changes without a place; with",
      'one it is the move among siblings above (a child stays under its parent).',
      'A name already used in that workspace gets the first free -2, -3 …, for the session and its',
      'descendants: after a move give sessions by ID, or by the names `session list` shows then.',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE, ...SESSION_MOVE_OPTIONS],
    run: async (ctx) => silent(await ctx.call('session.move', { ...sessionRef(ctx), ...sessionMoveTarget(ctx) })),
  },
  {
    noun: 'session',
    verb: 'close',
    summary: 'Close a session (its processes are killed)',
    details: [
      "Without --with-helpers the session's helpers (its child sessions in the sidebar tree) stay",
      'open and move up a level, in place. With it the session and all its helpers, at any depth,',
      'close (a session without helpers closes alone). A split helper opened off the session itself',
      'sits beside it in the tree, so it is not one of its helpers and stays open. Never asks;',
      'prints nothing (with --json, the closed session).',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE, { name: 'with-helpers', help: 'close its helpers (child sessions, at any depth) too' }],
    run: async (ctx) => {
      const params: Record<string, unknown> = sessionRef(ctx);
      if (ctx.options['with-helpers'] === true) params.withHelpers = true;
      return silent(await ctx.call('session.close', params));
    },
  },
  {
    noun: 'session',
    verb: 'reopen',
    summary: 'Reopen a closed session and print its ID',
    details: [
      'Brings back a session closed by mistake (by `session close` or in the window), under its own',
      'ID: in its workspace, under its parent when that is open (else at the top level), at its old',
      'place among its siblings, with its name (-2 … when taken now), folder, owner and input lock.',
      'Its terminal shows the output it had when it closed, then a `── reopened · <date> <time> ──`',
      'line, then a new shell in its folder (a session that ran a program instead of a shell comes',
      'back as a shell too). When Claude Code ran in it and Claude still has that conversation,',
      '`claude … --resume <id>` is typed at the first prompt (whatever restore.enabled says); no',
      'other program is run again. Helpers closed with it (`session close --with-helpers`, Close All',
      'in the window) come back with it in their old tree; helpers that moved up a level when it',
      'closed alone move back under it while they are still where they moved to.',
      "<s> is the closed session's ID (a closed session has no name to look it up by); a helper",
      "closed with its parent brings back the whole close and prints the helper's ID. Without <s>",
      'the newest close of either kind comes back and its top session is printed. The window',
      "selection does not change. The window's shortcut reopens only the window's own closes.",
      'Mindal remembers the newest 20 closes made in the window and the newest 20 made through the',
      'CLI, also across a restart; closing a workspace forgets the closes in it.',
    ],
    args: [{ name: 's', help: "the closed session's ID (s_…; default: the newest close)", optional: true }],
    options: [],
    run: async (ctx) => {
      const id = ctx.args.s;
      if (id !== undefined && !isId('s', id)) {
        throw new UsageError("session reopen takes a closed session's ID (s_…), not a name", 'mindal session reopen');
      }
      const session = (await ctx.call('session.reopen', id === undefined ? {} : { session: id })) as Session;
      return { json: session, text: session.id };
    },
  },
  {
    noun: 'session',
    verb: 'unsplit',
    summary: 'Take a session out of its split (it keeps running)',
    details: [
      'The session leaves the split it is shown in side by side with other sessions; the other',
      'panes take its width, and a split left with one session ends. Nothing changes for a session',
      'in no split. When it is the selected session the window shows it alone; otherwise the window',
      'keeps showing what it showed, without that pane.',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE],
    run: async (ctx) => silent(await ctx.call('session.unsplit', sessionRef(ctx))),
  },
  {
    noun: 'session',
    verb: 'join',
    summary: "Show an open session side by side with another, in that session's split",
    usage: 'mindal session join <s> --split-of <s> [--workspace <W>] [--json]',
    details: [
      'The session joins the split of the --split-of session, right after it (a new split of the',
      'two when that session is in none), and the widths of that split become equal. A session in',
      'another split leaves it first (that split ends when one session is left in it); nothing',
      'changes when it is already in the split of the --split-of session. Both sessions must be in',
      "the same workspace. The session's place in the sidebar, its parent, owner and input lock",
      'stay as they are. The window shows the change only when the split of the selected session',
      'changes; the selected session and the focus stay. `mindal session unsplit` takes it out again.',
      ...SESSION_REF_DETAILS,
      "A --split-of name is looked up in the session's own workspace.",
    ],
    args: [SESSION_ARG],
    options: [
      SESSION_WORKSPACE,
      { name: 'split-of', value: 's', help: "join the split of this session, right after it (ID or name, in the session's workspace)", required: true },
    ],
    run: async (ctx) => {
      const help = 'mindal session join';
      const splitOf = stringOption(ctx, 'split-of');
      if (!splitOf?.trim()) throw new UsageError('--split-of needs a session', help);
      try {
        return silent(await ctx.call('session.join', { ...sessionRef(ctx), splitOf }));
      } catch (error) {
        throw splitOfError(error, splitOf, help);
      }
    },
  },
  {
    noun: 'session',
    verb: 'select',
    summary: "Select a session in Mindal's window (shows a hidden window)",
    details: [
      "Selects the session in Mindal's window, unfolding the sessions above it, as if the user had",
      'clicked it. A hidden or minimized window is shown without taking the focus from the app the',
      'user works in. Fails (exit 1) when Mindal runs without a window.',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE],
    run: async (ctx) => silent(await ctx.call('session.select', sessionRef(ctx))),
  },
  {
    noun: 'status',
    verb: 'set',
    summary: "Set a session's status (shown in the sidebar)",
    details: [
      `States: ${STATUS_STATES.join(', ')}.`,
      '--hook is meant only for the hook commands of Claude Code and Codex (`mindal setup claude`',
      'and `mindal setup codex` install them): it reads stdin, so elsewhere it may consume input',
      'meant for the next command. For every state the hook\'s JSON is read from stdin when it is',
      `not a terminal, for at most ${HOOK_INPUT_TIMEOUT_MS} ms. A JSON with \`"transcript_path": null\` reports`,
      'nothing for any state: a Codex run without a transcript (Codex\'s internal threads, which',
      'never end their turn, and a `codex --ephemeral` or `codex exec --ephemeral` run) shows no',
      'status at all. The Claude session id in the JSON decides where the status goes:',
      '  - a Claude session under Claude\'s background supervisor (CLAUDE_JOB_DIR ends in the first',
      '    8 characters of its id): every Mindal session running `claude attach <ref>` of it',
      '    (not the session named), none when it is not attached; a session goes back to idle',
      '    with an empty bar when its attach command ends;',
      '  - any other: the session named, left alone when the hook belongs to a nested agent (a',
      '    claude or codex started by another claude, codex or kiro-cli in the session, or in a',
      '    background Claude session), or when MINDAL_RUN_ID is not the running Mindal\'s (an agent',
      '    started before Mindal restarted).',
      'Claude Code (2.1.295 and later), Codex (0.164 and later) and Kiro CLI (3.14 and later, which',
      'has no hooks of Mindal\'s) also state their status to the terminal themselves (OSC 7501),',
      'sooner than a hook. While one does, a --hook report that contradicts it changes nothing:',
      'working and blocked count only when the agent states the same, idle not while it states',
      'working or blocked, done never (the agent states its own; a Claude Code turn that leaves only',
      'background shells running is done after its last Stop hook).',
      'A status set without --hook always counts.',
      '`idle --hook` (the SessionEnd hook; for Codex also Interrupt, Esc in a turn) also clears',
      'the session bar, unless the hook\'s JSON says `"reason": "clear"` (/clear).',
      'The message (--msg) shows as a dim line under the session\'s name in the sidebar (none for',
      'idle) and in `session list`. A status set without --msg (or with --msg \'\') clears it, and',
      'so does the user opening a done session or an agent writing into it. A --hook report',
      'without --msg keeps it while the session goes on working, gets blocked or reports an error',
      '(not a done session\'s message, which tells what ended), and clears it on done from another',
      'state (the turn ended) and on idle. The user opening a blocked session (or an agent writing',
      'into it) hides it and keeps it aside: the next working, blocked or error --hook report',
      'without --msg shows it again. The UserPromptSubmit hook\'s `working --hook` (its JSON\'s',
      '"hook_event_name") starts a new turn: it clears the message and the one kept aside. Never',
      'saved: after a restart sessions start idle without one.',
      'Known limit: the installed hooks run only with MINDAL_SESSION_ID set, so a background',
      'supervisor started outside Mindal reports nothing. Way out: `claude daemon stop`, then',
      'start the supervisor (`claude --bg`, /bg, ←) from a Mindal session. Likewise, hooks that',
      'Codex runs in its shared background app-server (outside Mindal) report nothing. Way out:',
      '`codex --no-daemon`, or `codex features disable daemon_auto_start` then',
      '`codex app-server daemon stop`.',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG, { name: 'state', help: 'the new state' }],
    options: [
      SESSION_WORKSPACE,
      { name: 'msg', value: 'text', help: "a short message, shown as a dim line under the session's name in the sidebar" },
      { name: 'hook', help: 'called from a Claude Code or Codex hook: do nothing for a nested agent' },
    ],
    run: async (ctx) => {
      checkStatus(ctx.args.state!, 'mindal status set');
      const params: Record<string, unknown> = { ...sessionRef(ctx), state: ctx.args.state };
      const msg = stringOption(ctx, 'msg');
      if (msg !== undefined) params.msg = msg;
      if (ctx.options.hook !== true) return silent(await ctx.call('session.setStatus', params));
      // A hook: its JSON is read for every state (Claude Code and Codex close stdin after it, so
      // the read waits for nothing). It names the Claude session, which decides where the report
      // goes under the background supervisor (report-target.ts); `reason` tells the SessionEnd
      // hook's /clear, `hook_event_name` the UserPromptSubmit hook's new turn, and
      // `transcript_path` a run without a transcript. Parsed once: PostToolUse's JSON holds the
      // tool's whole response.
      const input = hookObject(await ctx.readStdin(HOOK_INPUT_TIMEOUT_MS));
      // A Codex run without a transcript (its internal threads, which never send Stop, and a
      // `--ephemeral` run) reports nothing for any state, so it never shows half its statuses.
      if (isEphemeralHook(input)) return { json: { skipped: true }, text: null };
      const routed = await routeReport(
        { claudeSession: claudeSessionOf(input), session: ctx.args.s, workspace: stringOption(ctx, 'workspace') },
        { env: ctx.env, call: ctx.call },
      );
      if (routed.sessions.length === 0) return { json: { skipped: true }, text: null };
      // The SessionEnd hook: a Claude that ends clears its line, one that ran /clear keeps it.
      const clearBar = ctx.args.state === 'idle' && !sessionEndKeepsBar(input);
      // Without --msg a hook keeps the agent's message (the Model's `nextStatusMsg` rule), except
      // UserPromptSubmit's: a new turn clears the last one's message and the one kept aside.
      const message = msg !== undefined ? { msg } : isPromptSubmit(input) ? {} : { keepMsg: true };
      // The core drops a hook's report that contradicts what the agent itself states (OSC 7501).
      const hook = ctx.args.state === 'done' && leavesOnlyShells(input) ? { hook: true, shellsLeft: true } : { hook: true };
      let result: unknown = null;
      for (const session of routed.sessions) {
        await skipGoneRouted(routed.background, async () => {
          result = await ctx.call('session.setStatus', { session, state: ctx.args.state, ...message, ...hook, ...routed.params });
          if (clearBar) result = await ctx.call('session.setBar', { session, items: [], ...routed.params });
        });
      }
      return silent(result);
    },
  },
  {
    noun: 'bar',
    verb: 'set',
    summary: "Set a session's bar (the line under its terminal in the window)",
    details: [
      '--items is a JSON array of items, drawn back to back on one line:',
      '  {"type": "text", "text": "Max 5x "}                       the text, spaces kept',
      '  {"type": "meter", "value": 0.4, "width": 6}               ▰▰▱▱▱▱ (value 0–1, width 1–20)',
      '  {"type": "meter", "value": 0.4, "style": "graphic"}       a drawn bar, as long as a ▰▱ meter of its width',
      '  {"type": "countdown", "to": <Unix seconds>, "done": "—"}  the time left in minutes, e.g. 2h 15m',
      '  {"type": "time", "at": <Unix seconds>, "day": "auto"}     the local time, 18:40 or Fri 18:40',
      '  {"type": "separator"}                                     │',
      '  {"type": "spacer"}                                        empty space: the free width',
      'Spacers share the line\'s free width equally (text, spacer, text puts the second text at',
      'the right end) and shrink to nothing first when the line is too narrow; `bar show` prints',
      'a spacer as two spaces between items. A separator or a spacer takes no other fields.',
      'A countdown shows 0m under a minute and "done" once "to" is reached. A time shows its',
      'weekday when it is not today ("day": "auto", the default) or never ("day": "never").',
      'A countdown or time with "repeat" (seconds, 60 to a year) rolls on past its time to the',
      'next "to"/"at" + k·repeat. A meter\'s "style" is "text" (▰▱, the default, also for a meter',
      'without "style") or "graphic" (a rounded bar in the window; `bar show` still prints ▰▱);',
      'another "style" (the meter is text), or "style" on another item, is dropped like any',
      'unknown key. Every item but a separator or a spacer may have "color" (a name or a hex',
      'colour #rgb / #rrggbb), "title" (a tooltip) and "from"/"until" (Unix seconds: shown',
      'while from ≤ now < until).',
      `Colour names: ${BAR_COLORS.join(', ')}. At most ${MAX_BAR_ITEMS} items; a text`,
      `or "done" at most ${MAX_BAR_TEXT} characters, a title at most ${MAX_BAR_TITLE}; unknown keys are dropped.`,
      '[] clears the bar, as `mindal bar clear` does.',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE, { name: 'items', value: 'json', help: 'the items, a JSON array', required: true }],
    run: async (ctx) => {
      const items = parseItemsOption(stringOption(ctx, 'items')!);
      return silent(await ctx.call('session.setBar', { ...sessionRef(ctx), items }));
    },
  },
  {
    noun: 'bar',
    verb: 'show',
    summary: "Print a session's bar as text",
    details: [
      'Prints the line as the window shows it now: the items with from ≤ now < until, in this',
      "computer's local time; (empty) when the session has no bar or no item is shown now (the",
      'window then draws no line). --json prints all the items,',
      'those not shown now too.',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE],
    run: async (ctx) => {
      const session = (await ctx.call('session.get', sessionRef(ctx))) as Session;
      const now = Date.now() / 1000;
      return { json: session.bar, text: barShown(session.bar, now) ? barText(session.bar, now) : '(empty)' };
    },
  },
  {
    noun: 'bar',
    verb: 'clear',
    summary: "Clear a session's bar (the window hides the line)",
    details: SESSION_REF_DETAILS,
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE],
    run: async (ctx) => silent(await ctx.call('session.setBar', { ...sessionRef(ctx), items: [] })),
  },
  {
    noun: 'bar',
    verb: 'report',
    summary: "Draw Claude Code's plan, limits or cost in the session's bar (the status line command)",
    details: [
      'Claude Code runs it as its status line (`mindal setup claude` installs it) with the status',
      'line JSON on stdin. It works out the plan (subscription, API key, cloud provider), fills in',
      'the bar template (<data folder>/bar.txt, else the built-in default; see `mindal bar',
      'customize`) and sets the bar of the session(s) the report goes to: for a Claude session',
      'under Claude\'s background supervisor (CLAUDE_JOB_DIR ends in the first 8 characters of the',
      'Claude session id in the JSON), every Mindal session running `claude attach <ref>` of it, none when it',
      'is not attached; for any other, $MINDAL_SESSION_ID, unless MINDAL_RUN_ID is not the running',
      'Mindal\'s (a claude started before Mindal restarted) or the claude was started by another',
      'claude in the session or in a background Claude session. A limit window (5h, week) the',
      'status line lacks is kept from the session\'s previous report (estimated after its reset).',
      'Prints nothing; does nothing when neither MINDAL_SESSION_ID nor CLAUDE_JOB_DIR is set.',
      'Known limit: the installed status line runs it only with MINDAL_SESSION_ID set, so a',
      'background supervisor started outside Mindal reports nothing. Way out: `claude daemon',
      'stop`, then start the supervisor (`claude --bg`, /bg, ←) from a Mindal session.',
    ],
    args: [],
    options: [],
    run: async (ctx) => {
      const session = ctx.env.MINDAL_SESSION_ID;
      // Outside Mindal, unless it may be a background Claude session's report (report-target.ts;
      // the installed status line never runs it without MINDAL_SESSION_ID, a hand-written one could).
      if (!session && !ctx.env.CLAUDE_JOB_DIR) return silent({ reported: false });
      const input = await ctx.readStdin();
      let statusLine: unknown;
      try {
        statusLine = JSON.parse(input);
      } catch {
        throw new UsageError("stdin is not JSON: bar report reads Claude Code's status line JSON", 'mindal bar report');
      }
      const routed = await routeReport({ claudeSession: claudeSessionOf(statusLine), session }, { env: ctx.env, call: ctx.call });
      if (routed.sessions.length === 0) return silent({ reported: false });
      // A routed (background) report never records its Claude session on the attach session: the
      // attach session does not hold that conversation once the background job stops.
      const claudeSession = !routed.background && isObject(statusLine) ? statusLine.session_id : undefined;
      let reported = false;
      for (const target of routed.sessions) {
        await skipGoneRouted(routed.background, async () => {
          // The last report's windows: a window this report lacks is kept (estimated after its reset).
          const bar = await ctx.call('session.getBar', { session: target, ...routed.params });
          if (isObject(bar) && bar.skipped === true) return; // a stale MINDAL_RUN_ID: dropped by the core
          const previous = isObject(bar) && isObject(bar.memo) ? bar.memo.limits : undefined;
          const limits = reportedLimits(statusLine, previous);
          const items = reportedBarItems(ctx.env, ctx.cwd, statusLine, Date.now() / 1000, limits);
          await ctx.call('session.setBar', { session: target, items, memo: { limits }, claudeSession, ...routed.params });
          reported = true;
        });
      }
      return silent({ reported });
    },
  },
  {
    noun: 'bar',
    verb: 'customize',
    summary: 'Copy the default bar template to the data folder for editing',
    details: [
      'Writes the built-in template to <data folder>/bar.txt unless that file is there already',
      '(an edited one is kept), and prints its path. `mindal bar report` uses that file from then',
      'on; deleting it brings back the default. Works without a running Mindal.',
    ],
    args: [],
    options: [],
    run: async (ctx) => {
      const result = customizeBar(dataDirFrom(ctx.env, ctx.cwd));
      return { json: result, text: `Bar template: ${result.path} ${result.created ? '(created from the default)' : '(already there, unchanged)'}` };
    },
  },
  {
    noun: 'view',
    verb: 'open',
    summary: "Show a file (markdown, HTML, code, a log) or a web page over a session's terminal",
    details: [
      'The viewer covers the session\'s terminal in the window (only its pane in a split) until the',
      'user closes it (its Close button, or Close Session while its pane is the focused one) or',
      '`mindal view close` does; the terminal underneath keeps running and keeps its size. The',
      'window selection does not change (`mindal session select` shows the session).',
      '<target> is a markdown file (.md, .markdown; rendered in the terminal theme\'s colours), an',
      'HTML file (.html, .htm), any other text file (source code, config, a log, a diff; shown with',
      'line numbers and highlighting) or an http:// or https:// URL (e.g. a dev server). A relative',
      'path is taken from the current folder and literally: a line goes into --line, not into the',
      'path. Pictures, sound, video and other binary files are refused. A log opens at its end (or',
      'paused at --line) and follows the file until the user scrolls up; a log is a file named *.log,',
      '*.out, *.output or *.err (also rotated: app.log.1), syslog, *_log or *-log. A markdown or HTML',
      'page can load and link the files in its own folder and below, and web resources; its own scripts',
      'run only with --js (HTML files only). A viewer follows its file\'s changes; a URL page runs its',
      'scripts and is reloaded only by `view open` with the same URL. A session has one viewer:',
      'another `view open` replaces it; the same text file again goes to the new --line, or stays',
      'where it is without one. Viewers are not kept across a restart. Prints the viewer\'s kind',
      '(markdown, html, text or url) and target (with --json, the viewer {kind, target, js, revision,',
      'line, column}, where `js` is true only for an HTML file opened with --js: a URL page runs its',
      'scripts all the same; `line` and `column` are null without --line).',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG, { name: 'target', help: 'a markdown, HTML or text file, or an http:// or https:// URL' }],
    options: [
      SESSION_WORKSPACE,
      { name: 'line', value: 'n[:column]', help: 'scroll to this line, from 1, and mark it (text files only)' },
      { name: 'js', help: "run the HTML file's own scripts (HTML files only)" },
    ],
    run: async (ctx) => {
      const opened = viewTarget(ctx.args.target!, ctx.options.js === true, ctx.cwd, stringOption(ctx, 'line'));
      const session = (await ctx.call('view.open', { ...sessionRef(ctx), ...opened })) as Session;
      const viewer = session.viewer;
      return { json: viewer, text: viewer ? `${viewer.kind} ${viewer.target}` : null };
    },
  },
  {
    noun: 'view',
    verb: 'diff',
    summary: "Show a diff from stdin over a session's terminal",
    usage: '<diff> | mindal view diff <s> [--title <T>] [--workspace <W>] [--json]',
    details: [
      'Reads a unified git diff from stdin and shows it in the session\'s viewer (see `mindal view',
      'open --help`): the files with their added and removed lines, one or two columns, steps between',
      'the changes, a search. All changes of a branch, committed or not, with its new files (in bash or',
      'zsh, from any folder of the repository):',
      '  (',
      '    cd "$(git rev-parse --show-toplevel)" && tmp=$(mktemp -d) && trap \'rm -rf "$tmp"\' EXIT &&',
      '      index=$(git rev-parse --git-path index) && { [ ! -f "$index" ] || cp -p "$index" "$tmp/index"; } &&',
      '      export GIT_INDEX_FILE="$tmp/index" && git add --intent-to-add . &&',
      '      git diff --no-color --no-ext-diff --no-textconv --submodule=short --src-prefix=a/ --dst-prefix=b/ --merge-base main',
      '  ) | mindal view diff "$MINDAL_SESSION_ID" --title "My change"',
      'The base is the commit the work started from. In place of --merge-base main: --merge-base',
      'origin/main when the branch came from there or the commits on main are not pushed; --merge-base',
      '<first commit>^ for the work since that commit; HEAD for the uncommitted changes alone or during an',
      'unfinished merge; "$(git hash-object -t tree /dev/null)" in a repository without commits. To show a',
      'part, name paths from the repository\'s root after the base: -- src docs. The options keep the user\'s',
      'git settings from changing the input. The files that git does not track are added to a copy of git\'s',
      'index, not to the index itself.',
      'The diff is kept in memory only, until the page is closed or Mindal quits. The command run again',
      'shows its diff in the open page, which keeps its place. Refused: an empty diff, a text that is',
      'no diff, a combined diff (of a merge), and one over 16 MB. Prints the viewer\'s kind (diff) and',
      'its title (with --json, the viewer as `view open` prints it).',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE, { name: 'title', value: 'T', help: 'what the page is called (default: Changes)' }],
    run: async (ctx) => {
      if (ctx.stdinIsTerminal) throw new UsageError('no diff on stdin: pipe one in, e.g. git diff HEAD | mindal view diff <s>', VIEW_DIFF_HELP);
      const title = stringOption(ctx, 'title');
      const params = { ...sessionRef(ctx), diff: diffToShow(await ctx.readStdin()), ...(title !== undefined && { title }) };
      checkDiffRequest(params);
      const session = (await ctx.call('view.diff', params)) as Session;
      const viewer = session.viewer;
      return { json: viewer, text: viewer ? `${viewer.kind} ${viewer.target}` : null };
    },
  },
  {
    noun: 'view',
    verb: 'close',
    summary: "Close a session's viewer (the page shown over its terminal)",
    details: [
      'Succeeds also when the session shows no viewer (the user may have closed it). Prints nothing',
      '(with --json, the viewer after the close: null).',
      ...SESSION_REF_DETAILS,
    ],
    args: [SESSION_ARG],
    options: [SESSION_WORKSPACE],
    run: async (ctx) => {
      const session = (await ctx.call('view.close', sessionRef(ctx))) as Session;
      return silent(session.viewer);
    },
  },
  {
    noun: 'events',
    verb: '',
    summary: 'Print events as JSON lines until interrupted',
    details: [
      'Each line is {"event": "<name>", "data": <the workspace or session after the change>};',
      'settings.changed (without --workspace) carries {"values", "errors"} of settings.yaml.',
      'With --workspace, a session that moves to another workspace shows as a workspace.updated whose',
      '`sessions` no longer lists it; one that arrives, as workspace.updated and its session.updated.',
    ],
    args: [],
    options: [{ name: 'workspace', value: 'W', help: 'only the events of this workspace (ID or name)' }],
    run: async (ctx) => {
      const workspace = stringOption(ctx, 'workspace');
      const client = await ctx.connection();
      await client.subscribe(workspace === undefined ? {} : { workspace }, (message: EventMessage) => ctx.print(JSON.stringify(message)));
      await client.closed;
      throw new ConnectionLostError();
    },
  },
  {
    noun: 'settings',
    verb: '',
    summary: 'Print the app settings (settings.yaml) and their values',
    details: [
      `Prints the path of <data folder>/${SETTINGS_FILE}, each setting's value with its default and`,
      'range, and the problems of the file (a wrong value gives the default). Mindal creates the',
      'file with the defaults and comments at its first start and applies saved changes at once.',
      "Change one with 'mindal settings set <key> <value>'. Works without a running Mindal.",
      '',
      'Settings:',
      ...SETTINGS.map((spec) => `  ${spec.key.padEnd(KEY_WIDTH)} ${spec.comment} (default ${showValue(spec.default)})`),
    ],
    args: [],
    options: [],
    run: async (ctx) => {
      const dataDir = dataDirFrom(ctx.env, ctx.cwd);
      const path = settingsPath(dataDir);
      const { text, state } = readSettingsFile(dataDir);
      return { json: { path, values: state.values, errors: state.errors }, text: settingsReport(path, text === null, state) };
    },
  },
  {
    noun: 'settings',
    verb: 'set',
    summary: 'Change one app setting in settings.yaml',
    details: [
      `Writes <value> for <key> into <data folder>/${SETTINGS_FILE} (created from the default when`,
      "missing), keeping the file's comments and other keys; a running Mindal applies it at once.",
      'An unknown key or a wrong value is refused, and so is a file whose YAML does not parse: it',
      'is left as it is. Works without a running Mindal.',
      '',
      'Settings:',
      ...SETTINGS.map((spec) => `  ${spec.key.padEnd(KEY_WIDTH)} ${spec.range} (default ${showValue(spec.default)})`),
      '',
      'A true/false setting takes true or false; a list takes its words separated by commas',
      "(blocked,done) or in brackets as in the file ('[blocked, done]', [] for none), and",
      "'' sets the empty list.",
      '',
      "Example: mindal settings set bar.height 30; mindal settings set bar.color '#ffffff';",
      'mindal settings set notifications.statuses blocked,done; mindal settings set restore.enabled true',
    ],
    args: [
      { name: 'key', help: `the setting: ${SETTINGS.map((spec) => spec.key).join(', ')}` },
      { name: 'value', help: 'its new value' },
    ],
    options: [],
    run: async (ctx) => {
      const dataDir = dataDirFrom(ctx.env, ctx.cwd);
      const path = settingsPath(dataDir);
      let state: SettingsState;
      try {
        state = writeSetting(dataDir, ctx.args.key!, ctx.args.value!);
      } catch (error) {
        if (error instanceof MindalError && error.code === 'invalid_params') throw new UsageError(error.message, 'mindal settings set');
        throw error;
      }
      const lines = [`${ctx.args.key} set in ${path}`, ...state.errors];
      return { json: { path, values: state.values, errors: state.errors }, text: lines.join('\n') };
    },
  },
  {
    noun: 'skill',
    verb: 'show',
    summary: 'Print the instructions for agents',
    args: [],
    options: [],
    run: async () => ({ json: { text: skillText }, text: skillText.replace(/\n+$/, '') }),
  },
  {
    noun: 'setup',
    verb: 'claude',
    summary: 'Install the Mindal skill, status hooks and status line into Claude Code',
    details: [
      'Writes the skill to <config>/skills/mindal/SKILL.md and adds status hooks and a status line',
      '(`mindal bar report`, which feeds the session bar) to <config>/settings.json, keeping the',
      'other settings (the original is copied once to settings.json.mindal-backup). A status line',
      'of your own is kept, and the output says how to make it feed the session bar too.',
      '<config> is $CLAUDE_CONFIG_DIR or ~/.claude.',
      'Running it again changes nothing. Works without a running Mindal.',
    ],
    args: [],
    options: [],
    run: async (ctx) => {
      const result = await setupClaude({ env: ctx.env, cwd: ctx.cwd });
      return { json: result, text: result.message };
    },
  },
  {
    noun: 'setup',
    verb: 'codex',
    summary: "Install Mindal's status hooks into Codex",
    details: [
      'Adds status hooks to <codex home>/hooks.json, so Codex sessions in Mindal report their',
      'status: UserPromptSubmit, PreToolUse and PostToolUse → working, PermissionRequest →',
      'blocked, Stop → done, Interrupt (Esc in a turn) and SessionEnd → idle. The hooks are',
      'silent and do nothing outside a Mindal session.',
      '<codex home> is $CODEX_HOME or ~/.codex. The other hooks and keys of hooks.json stay where',
      'they are (the original is copied once to hooks.json.mindal-backup); config.toml and its',
      '`notify` are never changed.',
      'Codex runs new or changed hooks only after you trust them: start codex, open /hooks and',
      "trust Mindal's hooks (again after their command changes, e.g. another shim path).",
      'Running it again changes nothing. Works without a running Mindal; run it from a Mindal',
      'session, so the hooks name the shim of the Mindal you use.',
    ],
    args: [],
    options: [],
    run: async (ctx) => {
      const result = await setupCodex({ env: ctx.env, cwd: ctx.cwd });
      return { json: result, text: result.message };
    },
  },
];

const NOUNS = [...new Set(COMMANDS.map((c) => c.noun))];

/** The settings file's text (null when there is none) and the settings it gives (the theme file read); a file that cannot be read is an error. */
function readSettingsFile(dataDir: string): { text: string | null; state: SettingsState } {
  const text = readSettingsFileOrThrow(dataDir);
  return { text, state: withTerminalTheme(dataDir, parseSettings(text ?? '')) };
}

/** `mindal settings`' text: the path, each setting's value, default and range, the problems. */
function settingsReport(path: string, missing: boolean, state: SettingsState): string {
  const lines = [`Settings: ${path}${missing ? ' (not there yet: the defaults)' : ''}`];
  for (const spec of SETTINGS) {
    lines.push(`  ${`${spec.key}:`.padEnd(KEY_WIDTH + 1)} ${showValue(spec.get(state.values))}  (default ${showValue(spec.default)}, ${spec.range})`);
  }
  if (state.errors.length > 0) lines.push('Problems:', ...state.errors.map((e) => `  ${e}`));
  return lines.join('\n');
}

function commandName(command: Command): string {
  return command.verb ? `mindal ${command.noun} ${command.verb}` : `mindal ${command.noun}`;
}

// ---------------------------------------------------------------------------------------------
// Help

const GLOBAL_OPTIONS: OptionSpec[] = [
  { name: 'json', help: 'print the result (or the error) as JSON' },
  { name: 'help', help: 'show this help' },
];

function optionLabel(option: OptionSpec): string {
  const name = option.name === 'help' ? '-h, --help' : `--${option.name}`;
  return option.value ? `${name} <${option.value}>` : name;
}

function usageLine(command: Command): string {
  if (command.usage) return command.usage;
  const parts = [commandName(command), ...command.args.map((a) => (a.optional ? `[<${a.name}>]` : `<${a.name}>`))];
  for (const option of command.options) parts.push(option.required ? optionLabel(option) : `[${optionLabel(option)}]`);
  parts.push('[--json]');
  return parts.join(' ');
}

function listing(entries: [string, string][]): string[] {
  const width = Math.max(...entries.map(([label]) => label.length));
  return entries.map(([label, help]) => `  ${label.padEnd(width)}  ${help}`);
}

export function commandHelp(command: Command): string {
  const lines = [`Usage: ${usageLine(command)}`, '', `${command.summary}.`];
  if (command.details) lines.push('', ...command.details);
  if (command.args.length > 0) lines.push('', 'Arguments:', ...listing(command.args.map((a) => [`<${a.name}>`, a.help])));
  lines.push('', 'Options:', ...listing([...command.options, ...GLOBAL_OPTIONS].map((o) => [optionLabel(o), o.required ? `${o.help} (required)` : o.help])));
  return lines.join('\n');
}

function nounHelp(noun: string): string {
  const commands = COMMANDS.filter((c) => c.noun === noun);
  return [`Usage: mindal ${noun} <command> [arguments] [options]`, '', 'Commands:', ...listing(commands.map((c) => [c.verb, c.summary])), '', `Run 'mindal ${noun} <command> --help' for a command's arguments and options.`].join('\n');
}

export function mainHelp(): string {
  return [
    'Usage: mindal <command> [arguments] [options]',
    '',
    'Drives Mindal, the terminal for agents: workspaces, sessions and their statuses.',
    '',
    'Commands:',
    ...listing(COMMANDS.map((c) => [commandName(c).slice('mindal '.length), c.summary])),
    '',
    'Sessions are given explicitly: by ID (s_…), or by name with --workspace <W> (ID or name).',
    'Every command takes --json (machine-readable output) and --help.',
    '',
    'Exit codes: 0 success, 1 error or timeout, 2 invalid arguments, 3 target not found or',
    'ambiguous, 4 Mindal is not running.',
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Parsing

export type Parsed =
  | { kind: 'help'; text: string; json: boolean }
  | { kind: 'command'; command: Command; args: Record<string, string>; options: Record<string, string | true>; json: boolean };

/**
 * Parses the arguments (without `node` and the script); throws `UsageError`, with `json` set when
 * `--json` is given (also after the point of the error), so the error is printed as asked.
 */
export function parseArgs(argv: string[]): Parsed {
  const seen = { json: false };
  try {
    return parseWords(argv, seen);
  } catch (error) {
    if (error instanceof UsageError) error.json = seen.json;
    throw error;
  }
}

function parseWords(argv: string[], seen: { json: boolean }): Parsed {
  let help = false;
  /** The first error; the rest of the arguments are then only scanned for `--json`. */
  let failure: UsageError | undefined;
  let command: Command | undefined;
  let noun: string | undefined;
  const words: string[] = [];
  const options: Record<string, string | true> = {};
  let endOfOptions = false;

  const helpTarget = (): string => (command ? commandName(command) : noun ? `mindal ${noun}` : 'mindal');

  /** Takes the option or word at `i`; returns the index of the last argument it used. */
  const take = (i: number): number => {
    const arg = argv[i]!;
    if (!endOfOptions && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
      const spec = command?.options.find((o) => o.name === name);
      if (!spec) throw new UsageError(`Unknown option: --${name}`, helpTarget());
      if (Object.hasOwn(options, name)) throw new UsageError(`--${name} is given twice`, helpTarget());
      if (!spec.value) {
        if (eq >= 0) throw new UsageError(`--${name} takes no value`, helpTarget());
        options[name] = true;
        return i;
      }
      if (eq >= 0) {
        options[name] = arg.slice(eq + 1);
        return i;
      }
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError(`--${name} needs a value <${spec.value}>`, helpTarget());
      options[name] = value;
      return i + 1;
    }
    // A word: the noun, the verb, then the command's arguments.
    if (noun === undefined) {
      if (!NOUNS.includes(arg)) throw new UsageError(`Unknown command: ${arg}`);
      noun = arg;
      command = COMMANDS.find((c) => c.noun === noun && c.verb === '');
    } else if (command === undefined || (command.verb === '' && words.length === 0 && COMMANDS.some((c) => c.noun === noun && c.verb === arg))) {
      // A noun that is a command itself (`settings`) may still take a verb (`settings set`).
      command = COMMANDS.find((c) => c.noun === noun && c.verb === arg);
      if (!command) throw new UsageError(`Unknown command: ${noun} ${arg}`, `mindal ${noun}`);
    } else {
      words.push(arg);
    }
    return i;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && (arg === '-h' || arg === '--help')) {
      help = true;
      continue;
    }
    if (!endOfOptions && arg === '--json') {
      seen.json = true;
      continue;
    }
    if (failure) {
      // Skip a known option's value, so that a value `--json` is not taken for the flag.
      if (!endOfOptions && arg.startsWith('--') && !arg.includes('=') && command?.options.find((o) => o.name === arg.slice(2))?.value) i++;
      continue;
    }
    try {
      i = take(i);
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      failure = error;
    }
  }
  if (failure) throw failure;

  if (help || noun === undefined || command === undefined) {
    const text = command ? commandHelp(command) : noun ? nounHelp(noun) : mainHelp();
    if (help) return { kind: 'help', text, json: seen.json };
    throw new UsageError(noun ? `Missing command: mindal ${noun} <command>` : 'Missing command', helpTarget());
  }

  const target = commandName(command);
  if (words.length < command.args.filter((a) => !a.optional).length) {
    throw new UsageError(`Missing argument <${command.args[words.length]!.name}>`, target);
  }
  if (words.length > command.args.length) throw new UsageError(`Unexpected argument: ${words[command.args.length]}`, target);
  for (const option of command.options) {
    if (option.required && !Object.hasOwn(options, option.name)) throw new UsageError(`Missing option --${option.name} <${option.value}>`, target);
  }
  const args: Record<string, string> = {};
  command.args.forEach((spec, i) => {
    if (i < words.length) args[spec.name] = words[i]!;
  });
  return { kind: 'command', command, args, options, json: seen.json };
}

// ---------------------------------------------------------------------------------------------
// Running

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** All of stdin as text; empty when not given (with `timeoutMs`, what came in by then when stdin has not ended). */
  stdin?: (timeoutMs?: number) => Promise<string>;
  stdinIsTerminal?: boolean;
  env: EnvVars;
  cwd: string;
}

function errorPayload(error: unknown): { code: CliErrorCode; message: string } {
  if (error instanceof UsageError) return { code: 'invalid_params', message: error.message };
  if (error instanceof NotRunningError) return { code: 'not_running', message: error.message };
  if (error instanceof RemoteError) return error.payload;
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) };
}

/** Runs the CLI; resolves the exit code. Never throws. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  // Whether errors print as JSON: the parser's decision, also for its own usage errors.
  let json = false;
  // Set by `connection()`; a holder, so the `finally` below sees the closure's assignment.
  const opened: { client: MindalClient | null } = { client: null };
  try {
    const parsed = parseArgs(argv);
    json = parsed.json;
    if (parsed.kind === 'help') {
      io.stdout(parsed.json ? `${JSON.stringify({ help: parsed.text })}\n` : `${parsed.text}\n`);
      return EXIT.ok;
    }
    const { command } = parsed;
    let connecting: Promise<MindalClient> | null = null;
    const connection = (): Promise<MindalClient> => {
      connecting ??= connectDiscovered(io.env, io.cwd).then((c) => (opened.client = c));
      return connecting;
    };
    const output = await command.run({
      args: parsed.args,
      options: parsed.options,
      json: parsed.json,
      env: io.env,
      cwd: io.cwd,
      print: (line) => io.stdout(`${line}\n`),
      warn: (line) => io.stderr(`${line}\n`),
      readStdin: io.stdin ?? (async () => ''),
      stdinIsTerminal: io.stdinIsTerminal ?? false,
      call: async (method, params) => (await connection()).call(method, params),
      connection,
    });
    if (parsed.json) io.stdout(`${JSON.stringify(output.json ?? null)}\n`);
    else if (output.text !== null) io.stdout(`${output.text}\n`);
    return EXIT.ok;
  } catch (error) {
    if (error instanceof UsageError && error.json) json = true;
    const payload = errorPayload(error);
    if (json) io.stdout(`${JSON.stringify({ error: payload })}\n`);
    else {
      io.stderr(`mindal: ${payload.message}\n`);
      if (error instanceof UsageError) io.stderr(`Run '${error.help} --help' for usage.\n`);
    }
    return exitCodeFor(payload.code);
  } finally {
    opened.client?.close();
  }
}

/**
 * All of the process's stdin; empty for a terminal (nothing is piped in). With `timeoutMs`, what
 * came in by then when stdin has not ended (stdin is then let go, so the CLI can exit).
 */
function readStdin(timeoutMs?: number): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    const onData = (chunk: Buffer): void => void chunks.push(chunk);
    const onEnd = (): void => finish(Buffer.concat(chunks).toString('utf8'));
    const onError = (): void => finish('');
    const finish = (text: string): void => {
      clearTimeout(timer);
      stdin.off('data', onData).off('end', onEnd).off('error', onError);
      resolve(text);
    };
    stdin.on('data', onData).on('end', onEnd).on('error', onError);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        finish(Buffer.concat(chunks).toString('utf8'));
        stdin.destroy();
      }, timeoutMs);
    }
  });
}

async function main(): Promise<void> {
  // `mindal events | head -1`: a closed pipe ends the CLI quietly.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(EXIT.ok);
    throw error;
  });
  const code = await runCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    stdin: readStdin,
    stdinIsTerminal: process.stdin.isTTY === true,
    env: process.env,
    cwd: process.cwd(),
  });
  process.exitCode = code;
}

// Run only as the entry point (the bundle), not when a test imports the parser.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  void main();
}
