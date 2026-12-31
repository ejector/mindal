// The status and bar reports that `mindal-host keep` (host/src/keep.rs) kept, while Mindal was
// closed or its CLI could not run: one file each in `hosts/<session id>.reports/`, named in the order in which they came, and
// in `hosts/background.reports/` those of Claude sessions under Claude's background supervisor. They
// are applied as the CLI would have done it (`src/core/reports.ts`), with the environment, the time
// and the parent processes of then.
//
// A report is applied at least once: its file goes when the session's process has the note with its
// result. One that is applied again after a crash comes to the same status.
import { readdir, readFile, rm, rmdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { hookShouldReport } from './hook-guard';
import { reportBar, reportStatus } from './reports';
import { hostsFolder } from './host-files';
import type { KeptAt } from './model';
import { isObject, MindalError, STATUS_STATES, type SessionId } from './protocol';

/** The folder of the reports of background Claude sessions, in place of a session's ID. */
export const BACKGROUND = 'background';
const SUFFIX = '.reports';

export const reportsFolder = (dataDir: string, name: string): string => join(hostsFolder(dataDir), name + SUFFIX);

interface KeptProcess {
  pid: number;
  ppid: number;
  /** As `ps` says it: `comm` on macOS, where `args` is the command line of a JavaScript runtime; `args` elsewhere. */
  command: string;
  args: string | null;
}

export interface KeptReport {
  path: string;
  kind: 'status' | 'bar';
  session: SessionId;
  /** When it was made, in ms since 1970. */
  at: number;
  state: string;
  msg: string | undefined;
  hook: boolean;
  input: Record<string, unknown> | undefined;
  env: Record<string, string>;
  cwd: string | null;
  /** The programs above the report from `start` on, or null when they could not be read. */
  parents: { start: number; processes: KeptProcess[] } | null;
}

/** The report of a file, or null when it is none that this version knows. */
export function parseKeptReport(path: string, text: string): KeptReport | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const { kind, session, at, state = '', msg, hook, input, env, cwd, parents } = value;
  if ((kind !== 'status' && kind !== 'bar') || typeof session !== 'string' || typeof at !== 'number' || typeof state !== 'string') return null;
  if (kind === 'status' && !(STATUS_STATES as readonly string[]).includes(state)) return null;
  const isProcess = (one: unknown): one is KeptProcess => isObject(one) && typeof one.pid === 'number' && typeof one.ppid === 'number' && typeof one.command === 'string';
  return {
    path,
    kind,
    session,
    at,
    state,
    msg: typeof msg === 'string' ? msg : undefined,
    hook: hook === true,
    input: isObject(input) ? input : undefined,
    env: Object.fromEntries(Object.entries(isObject(env) ? env : {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    cwd: typeof cwd === 'string' ? cwd : null,
    parents:
      isObject(parents) && typeof parents.start === 'number' && Array.isArray(parents.processes)
        ? { start: parents.start, processes: parents.processes.filter(isProcess) }
        : null,
  };
}

const namesIn = (folder: string): Promise<string[]> => readdir(folder).catch(() => []);

/** The reports in a folder, in order. Files that hold none are removed. */
async function readReports(folder: string): Promise<KeptReport[]> {
  const reports: KeptReport[] = [];
  for (const name of (await namesIn(folder)).filter((one) => one.endsWith('.json')).sort()) {
    const path = join(folder, name);
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) continue;
    const report = parseKeptReport(path, text);
    if (report) reports.push(report);
    else await remove([path]);
  }
  return reports;
}

/** Removes files, the oldest first: what a crash leaves are the last ones. */
async function remove(paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    await rm(path, { force: true, maxRetries: 5 }).catch((error: unknown) => console.error(`Mindal: removing ${path} failed:`, error));
  }
}

/** Whether the report may have come from an agent inside another one, or from outside the session: as the CLI finds it out. */
function mayReport({ env, parents }: KeptReport): boolean {
  return hookShouldReport({
    env,
    startPid: parents?.start,
    readTable: (column) => {
      if (!parents) throw new Error('They could not be read');
      const line = ({ pid, ppid, command, args }: KeptProcess): string => `${pid} ${ppid} ${column === 'args' ? (args ?? command) : command}\n`;
      return parents.processes.map(line).join('');
    },
  });
}

export interface KeptReportsOptions {
  dataDir: string;
  /** Ms since 1970. */
  now: () => number;
  /** Since when this Mindal answers. A report from after that is applied as one that came the usual way. */
  openedAt: number;
  /** The operations that the CLI asks Mindal for. */
  call: (method: string, params: Record<string, unknown>, kept: KeptAt) => unknown;
  /**
   * What the reports of a session are worth: `apply` them, only the `live` ones, since this Mindal is
   * open (it has started the session's process itself), `leave` them for the next start (its
   * process is there but cannot be used), or `drop` them.
   */
  fate: (id: SessionId) => 'apply' | 'live' | 'leave' | 'drop';
  /** Resolves when the session's process has the note of now. */
  keepNote: (id: SessionId) => Promise<void>;
  isStopping: () => boolean;
}

export class KeptReports {
  /** What was applied and may still be there: `<path> <session>`. */
  private readonly applied = new Set<string>();
  /** The late readings, one after another. */
  private late: Promise<void> = Promise.resolve();

  constructor(private readonly options: KeptReportsOptions) {}

  /** Applies the reports of a session that was just taken on, before anybody else reports for it. */
  async replay(id: SessionId): Promise<void> {
    const { dataDir } = this.options;
    const own = await readReports(reportsFolder(dataDir, id));
    const others = await readReports(reportsFolder(dataDir, BACKGROUND));
    if (own.length + others.length === 0) return;
    // Until then a command that ended meanwhile may not have been reported.
    await this.options.keepNote(id);
    for (const report of own) await this.apply(report);
    // Those stay until every session was found: another one may show the same Claude session.
    for (const report of others) await this.apply(report, id);
    await this.finish(own, [id]);
  }

  /**
   * Reads the folder of a session, or of the background ones, once more: a report may have been
   * written after `replay` had read it, by a hook that had found Mindal closed. To be called when
   * the session was found (for the background ones: all of them).
   */
  replayLate(name: string): Promise<void> {
    const run = this.late.then(() => this.readAgain(name));
    this.late = run.catch((error: unknown) => console.error('Mindal: applying kept reports failed:', error));
    return this.late;
  }

  private async readAgain(name: string): Promise<void> {
    const fate = name === BACKGROUND ? 'apply' : this.options.fate(name);
    if (fate === 'drop') await this.drop(name);
    if (fate === 'drop' || fate === 'leave') return;
    const reports = await readReports(reportsFolder(this.options.dataDir, name));
    const changed = new Set<SessionId>();
    for (const report of reports) {
      if (fate === 'live' && !this.keptAt(report).isLive) continue;
      for (const id of await this.apply(report)) changed.add(id);
    }
    if (reports.length > 0) await this.finish(reports, changed);
  }

  /** Reads all folders once more; those of sessions that are gone are removed. To be called when every session was found. */
  async replayAllLate(): Promise<void> {
    const names = (await namesIn(hostsFolder(this.options.dataDir))).filter((name) => name.endsWith(SUFFIX));
    await Promise.all(names.map((name) => this.replayLate(basename(name, SUFFIX))));
  }

  /** The session is gone, and nobody asks for its reports any more. */
  async drop(id: SessionId): Promise<void> {
    await rm(reportsFolder(this.options.dataDir, id), { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }

  /** When a report was made. One of a time that is still to come is from before the clock was set back. */
  private keptAt({ at }: KeptReport): KeptAt {
    const now = this.options.now();
    return { at: Math.min(at, now), isLive: at > this.options.openedAt && at <= now };
  }

  /** Applies a report to its sessions, or to `only` one of them, unless that was done before. Returns those that it changed. */
  private async apply(report: KeptReport, only?: SessionId): Promise<SessionId[]> {
    const { dataDir, call, isStopping } = this.options;
    if (isStopping()) return [];
    const kept = this.keptAt(report);
    const changed: SessionId[] = [];
    const ctx = {
      env: { ...report.env, MINDAL_DATA_DIR: dataDir },
      cwd: report.cwd ?? dataDir,
      at: Math.floor(kept.at / 1000),
      guard: () => mayReport(report),
      call: async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
        if (method === 'session.route') {
          const result = await call(method, params, kept);
          const sessions = isObject(result) && Array.isArray(result.sessions) ? (result.sessions as SessionId[]) : [];
          return { sessions: sessions.filter((id) => (only === undefined || id === only) && !this.applied.has(`${report.path} ${id}`)) };
        }
        // Those of a background report were chosen by the route.
        if (params.background !== true && this.applied.has(`${report.path} ${report.session}`)) return { skipped: true };
        changed.push(params.session as SessionId);
        return call(method, params, kept);
      },
    };
    try {
      if (report.kind === 'bar') await reportBar({ session: report.session, statusLine: report.input }, ctx);
      else await reportStatus({ session: report.session, state: report.state, msg: report.msg, hook: report.hook ? { json: report.input } : undefined }, ctx);
    } catch (error) {
      // Refused, as the CLI would have been: the program has exited, say.
      if (!(error instanceof MindalError)) console.error(`Mindal: applying the kept report ${report.path} failed:`, error);
    }
    for (const id of changed) this.applied.add(`${report.path} ${id}`);
    return changed;
  }

  /** Removes the files of reports once the processes of the sessions that they changed have the result. */
  private async finish(reports: readonly KeptReport[], changed: Iterable<SessionId>): Promise<void> {
    await Promise.all([...changed].map((id) => this.options.keepNote(id)));
    if (this.options.isStopping()) return;
    await remove(reports.map((report) => report.path));
    // Not while it holds others.
    if (reports[0]) await rmdir(join(reports[0].path, '..')).catch(() => {});
  }
}
