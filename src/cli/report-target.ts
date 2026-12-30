// Which Mindal sessions a Claude Code or Codex hook (`status set --hook`) or status line report
// (`bar report`) applies to.
// - A report of a Claude session under Claude's background supervisor carries the supervisor's
//   environment (the shell that started it: maybe another Mindal session, maybe an older run), so
//   its `MINDAL_SESSION_ID` says nothing. It is recognized by `CLAUDE_JOB_DIR=<config>/jobs/<jobId>`
//   whose `<jobId>` is the first 8 characters of the report's Claude `session_id`, skips the
//   nested-agent guard (the supervisor is no Mindal descendant) and goes to every session that runs
//   `claude attach <ref>` of it (`session.route` with `background`). A nested claude started inside
//   a background session inherits `CLAUDE_JOB_DIR` but has another session id: not background, and
//   dropped without the guard (it runs under the supervisor, never in a Mindal session: session envs
//   never carry `CLAUDE_JOB_DIR`, and its `MINDAL_SESSION_ID` is the supervisor's).
//   A background report without `MINDAL_SESSION_ID` (a supervisor started outside Mindal) is
//   routed too, but the hook and status line commands `mindal setup claude` installs never run the
//   CLI without it (`[ -z "$MINDAL_SESSION_ID" ] || …`, R7): only a hand-written command reaches it.
// - Any other report (no `CLAUDE_JOB_DIR`) keeps today's rules (the guard, `MINDAL_SESSION_ID`), with
//   no `session.route` round trip: its calls carry `MINDAL_RUN_ID` as the internal param `runId`, and
//   the core drops them when it is not that of the session's program (a supervisor of an earlier run).
import { isClaudeJobId } from '../core/claude-sessions';
import { isObject } from '../core/protocol';
import type { EnvVars } from '../core/shell-env';
import { hookShouldReport } from './hook-guard';

/** The Claude session id (`session_id`) of a hook's or status line's JSON; undefined when absent or not JSON. */
export function claudeSessionOf(input: string | unknown): string | undefined {
  let value: unknown = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      return undefined;
    }
  }
  return isObject(value) && typeof value.session_id === 'string' && value.session_id !== '' ? value.session_id : undefined;
}

/**
 * The job id of a background Claude session's report: the last part of `CLAUDE_JOB_DIR`, lower case,
 * when it is a valid job id (`isClaudeJobId`, the rule `backgroundClaudeJobs` uses) and equals the
 * first 8 characters, lower case, of `claudeSession`; null for any other report.
 */
export function backgroundJobId(env: EnvVars, claudeSession: string | undefined): string | null {
  const jobDir = env.CLAUDE_JOB_DIR;
  if (!jobDir || claudeSession === undefined || claudeSession.length < 8) return null;
  const jobId = (jobDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '').toLowerCase();
  return isClaudeJobId(jobId) && jobId.length === 8 && jobId === claudeSession.slice(0, 8).toLowerCase() ? jobId : null;
}

export interface ReportTarget {
  /** The report's Claude session id, from its JSON. */
  claudeSession?: string;
  /** `MINDAL_SESSION_ID` (or the hook's session argument): the session of a report that is not background. */
  session?: string;
  /** The session's workspace, when `session` is a name. */
  workspace?: string;
}

export interface RouteOptions {
  env: EnvVars;
  call: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  /** The nested-agent guard (claude or codex); `hookShouldReport` by default (tests replace it). */
  guard?: (env: EnvVars) => boolean;
}

export interface RoutedReport {
  /** The Mindal sessions to apply the report to (none: do nothing). */
  sessions: string[];
  /** Whether they came from the background routing (the core then accepts the report only while routed). */
  background: boolean;
  /**
   * Params every setStatus/getBar/setBar call of the report adds to `session`: `background: true`
   * and the job's `jobId`, or the session's `workspace` and the internal `runId` (`MINDAL_RUN_ID`).
   */
  params: Record<string, unknown>;
}

/**
 * The sessions a report applies to (see the file comment). Only a background report connects
 * (`session.route`); any other gives its session as named, with `runId` in `params`. A report that
 * is not background with `CLAUDE_JOB_DIR` or without a session, or one the nested-agent guard
 * stops, goes nowhere.
 */
export async function routeReport(target: ReportTarget, options: RouteOptions): Promise<RoutedReport> {
  const nowhere: RoutedReport = { sessions: [], background: false, params: {} };
  const jobId = backgroundJobId(options.env, target.claudeSession);
  if (jobId !== null) {
    const result = await options.call('session.route', { background: true, claudeSession: target.claudeSession, jobId });
    return { sessions: routedSessions(result), background: true, params: { background: true, jobId } };
  }
  // Under the supervisor but not its own session (a nested claude): no Mindal session shows it.
  if (options.env.CLAUDE_JOB_DIR) return nowhere;
  if (!target.session) return nowhere;
  if (!(options.guard ?? ((env) => hookShouldReport({ env })))(options.env)) return nowhere;
  const params: Record<string, unknown> = {};
  if (target.workspace !== undefined) params.workspace = target.workspace;
  if (options.env.MINDAL_RUN_ID) params.runId = options.env.MINDAL_RUN_ID;
  return { sessions: [target.session], background: false, params };
}

function routedSessions(result: unknown): string[] {
  return isObject(result) && Array.isArray(result.sessions) ? result.sessions.filter((id): id is string => typeof id === 'string') : [];
}
