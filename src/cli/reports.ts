// What `mindal status set` and `mindal bar report` do with a report: a status, or the status line of
// Claude Code. The CLI runs it for a report that is made now, and the core for one that
// `mindal-host keep` kept while Mindal was closed (`src/core/kept-reports.ts`), with the environment
// and the time that it had then.
import { parseBarItems } from '../core/bar';
import { barErrorItem, checkedLimits, renderBarTemplate, statusLineLimits, withBarErrors, type BarLimits } from '../core/bar-template';
import { isObject, MindalError, type BarItem } from '../core/protocol';
import type { EnvVars } from '../core/shell-env';
import { readBarTemplate } from './bar-template-file';
import { readClaudePlan } from './claude-plan';
import { dataDirFrom, RemoteError } from './client';
import { claudeSessionOf, routeReport, type RouteOptions } from './report-target';

export interface ReportContext extends RouteOptions {
  cwd: string;
  /** When the report was made (Unix seconds); now by default. */
  at?: number;
}

export interface StatusReport {
  session: string;
  workspace?: string;
  state: string;
  msg?: string;
  /** The report of a hook, with the JSON object that it got (undefined: none, or not in time). */
  hook?: { json: Record<string, unknown> | undefined };
}

/**
 * Sets a session's status. The JSON of a hook names the Claude session, which decides where the
 * report goes under the background supervisor (report-target.ts); its `reason` tells the SessionEnd
 * hook's /clear, `hook_event_name` the UserPromptSubmit hook's new turn, and `transcript_path` a run
 * without a transcript.
 */
export async function reportStatus({ session: named, workspace, state, msg, hook }: StatusReport, ctx: ReportContext): Promise<unknown> {
  if (!hook) return ctx.call('session.setStatus', { session: named, ...(workspace !== undefined && { workspace }), state, ...(msg !== undefined && { msg }) });
  const input = hook.json;
  // A Codex run without a transcript (its internal threads, which never send Stop, and a
  // `--ephemeral` run) reports nothing for any state, so it never shows half its statuses.
  if (isEphemeralHook(input)) return { skipped: true };
  const routed = await routeReport({ claudeSession: claudeSessionOf(input), session: named, workspace }, ctx);
  if (routed.sessions.length === 0) return { skipped: true };
  // The SessionEnd hook: a Claude that ends clears its line, one that ran /clear keeps it.
  const clearBar = state === 'idle' && !sessionEndKeepsBar(input);
  // Without --msg a hook keeps the agent's message (the Model's `nextStatusMsg` rule), except
  // UserPromptSubmit's: a new turn clears the last one's message and the one kept aside.
  const message = msg !== undefined ? { msg } : isPromptSubmit(input) ? {} : { keepMsg: true };
  let result: unknown = null;
  for (const session of routed.sessions) {
    await skipGoneRouted(routed.background, async () => {
      result = await ctx.call('session.setStatus', { session, state, ...message, ...routed.params });
      if (clearBar) result = await ctx.call('session.setBar', { session, items: [], ...routed.params });
    });
  }
  return result;
}

/** Draws Claude Code's status line JSON in the bars that it goes to; whether there was one. */
export async function reportBar({ session, statusLine }: { session?: string; statusLine: unknown }, ctx: ReportContext): Promise<boolean> {
  const routed = await routeReport({ claudeSession: claudeSessionOf(statusLine), session }, ctx);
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
      const items = reportedBarItems(ctx.env, ctx.cwd, statusLine, ctx.at ?? Date.now() / 1000, limits);
      await ctx.call('session.setBar', { session: target, items, memo: { limits }, claudeSession, ...routed.params });
      reported = true;
    });
  }
  return reported;
}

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
