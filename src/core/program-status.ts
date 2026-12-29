// The Program Status Protocol (OSC 7501, revision 0.4), by which a program tells its terminal what
// it is doing: `parseProgramStatus` reads a report, `PROGRAM_STATUS_REPLY` answers the support
// query, and `ProgramStatus` keeps what the programs of one session stated and says what that means
// for the session's status. Only Claude Code and Codex set a status; other programs' reports are
// ignored. No Node APIs, no I/O.
import type { StatusState } from './types';

const STATES = ['idle', 'working', 'done', 'blocked', 'error'] as const satisfies readonly StatusState[];

/** The answer to the support query `OSC 7501 ; ? ST`. */
export const PROGRAM_STATUS_REPLY = `\x1b]7501;?:states=${STATES.join(',')}:kinds=permission,question,auth\x1b\\`;

/** A report, without the keys Mindal does not use (`kind`, `progress`, `title`, `msg`). */
export interface ProgramReport {
  state: StatusState | 'clear';
  /** The record's path (`build/test`); `''` is the root record. */
  id: string;
  app: string | null;
}

const MAX_SEQUENCE = 4096;
const MAX_ID = 128;
const KEY = /^[a-z]+$/;
const VALUE = /^[\w.,+/=-]+$/;
/** Up to 8 segments of up to 32 characters. */
const ID = /^[\w.,+=-]{1,32}(\/[\w.,+=-]{1,32}){0,7}$/;
const APP = /^[\w.+-]{1,32}$/;

/** Reads the text of an OSC 7501 sequence (after `7501;`): a report, the support query, or null for one to ignore. */
export function parseProgramStatus(data: string): ProgramReport | 'query' | null {
  if (data.length > MAX_SEQUENCE) return null;
  if (data.trim() === '?') return 'query';
  const values = new Map<string, string>();
  for (const pair of data.split(':')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const key = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    // A bad id discards the report: without its id it would be about the root record.
    if (key === 'id' && (value.length > MAX_ID || !ID.test(value))) return null;
    if (KEY.test(key) && VALUE.test(value)) values.set(key, value);
  }
  const state = values.get('state');
  if (state !== 'clear' && !isState(state)) return null;
  const app = values.get('app');
  return { state, id: values.get('id') ?? '', app: app !== undefined && APP.test(app) ? app : null };
}

function isState(value: string | undefined): value is StatusState {
  return (STATES as readonly (string | undefined)[]).includes(value);
}

/** What an input changes: the status to set, `settle` (`idle` without telling `session wait`: `Model.settleIdle`), or nothing. */
export type Effect = { set: StatusState } | { settle: true } | null;

/**
 * Whether the end of the program will be seen: `line` (the shell announced the command line that
 * runs, and so announces its end), `exec` (an `--exec` session ends with it), or `unknown`.
 */
export type ProgramEnds = 'line' | 'exec' | 'unknown';

/**
 * How a command line ended: `stopped` by the job control (Ctrl+Z), `noJob` (an `fg` that ended with
 * exit code 1: no such job, unless the job stated something since), or `ended`. The end of a `jobs`
 * or `bg` line is not told: no program at the terminal ended.
 */
export type LineEnd = 'stopped' | 'noJob' | 'ended';

type App = 'claude-code' | 'codex';

const isApp = (app: string | null): app is App => app === 'claude-code' || app === 'codex';

/** What the program at the terminal stated. */
interface Stated {
  /** The records by id, the least recently updated first. */
  records: Map<string, { state: StatusState; app: App }>;
  /**
   * The agent's turn: `question` (it only asked so far, e.g. whether to trust the folder), `running`,
   * or `left` (a question cleared without another statement).
   */
  turn: 'none' | 'question' | 'running' | 'left';
  /** A Stop hook said that only background shells are left: the next root `working` ends the turn. */
  shellsLeft: boolean;
  /** A hook reported while nothing was stated: an agent, though it states nothing (yet). */
  hooked: boolean;
}

const MAX_RECORDS = 64;

const nothingStated = (): Stated => ({ records: new Map(), turn: 'none', shellsLeft: false, hooked: false });

/** The state the records state together, or null. */
function statedBy(records: Stated['records']): StatusState | null {
  const states = [...records.values()].map((record) => record.state);
  if (states.includes('blocked')) return 'blocked';
  return records.get('')?.state ?? (states.includes('working') ? 'working' : null);
}

/** The states one session's programs stated, and what they mean for its status. */
export class ProgramStatus {
  private now = nothingStated();
  /** What the job stopped last (Ctrl+Z), the shell's current one, had stated, until `fg` takes it back. */
  private stopped: Stated | null = null;
  /** An agent whose records are not kept may be stopped too, so a job named by an `fg` may be that one. */
  private unknownAgent = false;
  /**
   * The line is an `fg` for the current job or a named one, `stopped` was there, and nothing was
   * stated since: the job may not exist, and a named one may be another than the one `stopped` is of.
   */
  private resuming: 'current' | 'named' | null = null;

  /** The state stated now, or null. */
  get stated(): StatusState | null {
    return statedBy(this.now.records);
  }

  /** A report of a program in the session. */
  report(report: ProgramReport, ends: ProgramEnds): Effect {
    if (report.app !== null && !isApp(report.app)) return null;
    const before = statedBy(this.now.records);
    if (report.state === 'clear') return this.clear(report.id, before, ends);
    const app = report.app ?? this.inheritedApp(report.id);
    if (app === null) return null;
    this.heard();
    const { records } = this.now;
    records.delete(report.id);
    records.set(report.id, { state: report.state, app });
    if (records.size > MAX_RECORDS) records.delete(records.keys().next().value!);
    const after = statedBy(records);
    // `blocked` again: the next prompt of a queue.
    if (after !== before || (after === 'blocked' && report.state === 'blocked')) return this.became(after, before);
    if (this.now.shellsLeft && report.id === '' && report.state === 'working') {
      this.closeTurn();
      return { set: 'done' };
    }
    return null;
  }

  /**
   * Whether a hook's report applies. Always while nothing is stated. Else `working` and `blocked`
   * only when they are stated, and `idle` unless one of them is: a hook arrives later than the
   * statement. `error` always: whether Claude Code states a failed turn is not known. `done` never:
   * the agent states its own, after all Stop hooks (another one may make the turn go on).
   * `shellsLeft`: a Stop hook that names background shells and nothing else.
   */
  hook(state: StatusState, shellsLeft = false): boolean {
    const stated = statedBy(this.now.records);
    if (stated !== null) {
      if (state === 'done') {
        if (shellsLeft && stated === 'working' && this.now.turn === 'running') this.now.shellsLeft = true;
        return false;
      }
      if ((state === 'working' || state === 'blocked') && state !== stated) return false;
      if (state === 'idle' && (stated === 'working' || stated === 'blocked')) return false;
      if (state === 'working') {
        this.now.turn = 'running';
        this.now.shellsLeft = false;
      }
    } else {
      this.now.hooked = true;
    }
    if (state === 'done' || state === 'error' || state === 'idle') this.closeTurn();
    return true;
  }

  /**
   * The shell runs `fg` or `%…`. The `current` job is the one stopped last: it goes on. Whether it
   * exists shows only at the line's end; when it does not, a status set here stays. A `named` one
   * (`fg %1`) may be another job, e.g. an editor: hooks are judged by what was put aside (not when
   * the job may be another agent), but nothing is set before the job states something.
   */
  resumed(job: 'current' | 'named'): Effect {
    if (!this.stopped) return null;
    this.resuming = job;
    if (job === 'named' && this.unknownAgent) return null;
    this.now = this.stopped;
    this.stopped = null;
    if (job === 'named') return null;
    const stated = statedBy(this.now.records);
    const open = this.now.turn === 'running' || this.now.turn === 'question';
    return open && (stated === 'working' || stated === 'blocked') ? { set: stated } : null;
  }

  /**
   * The shell's command line ended. An `fg` that ended as `noJob` had a job after all if one stated
   * something since. A named job that ended without a word was another one, as far as is known.
   */
  lineEnded(how: LineEnd): Effect {
    if (how === 'stopped') {
      this.jobStopped();
      return null;
    }
    if (this.resuming === 'named' || (how === 'noJob' && this.resuming === 'current')) {
      this.stopped ??= this.now;
      this.now = nothingStated();
      this.resuming = null;
      return null;
    }
    return this.programEnded();
  }

  /**
   * Puts what the job stated aside. With a second job stopped the shell does not tell which one a
   * later `fg` resumes, so nothing is kept then, nor of a named job that did not show whose it was.
   */
  private jobStopped(): void {
    const { records, turn, hooked } = this.now;
    const stated = records.size > 0 || turn !== 'none';
    if (this.stopped !== null || this.resuming === 'named') {
      this.stopped = null;
      this.unknownAgent = true;
    } else if (stated) {
      this.stopped = this.now;
    } else if (hooked) {
      this.unknownAgent = true;
    }
    this.now = nothingStated();
    this.resuming = null;
  }

  /** The program at the terminal stated something, so a job named by `fg` is an agent: what is still aside may be its own. */
  private heard(): void {
    if (this.resuming === 'named') this.stopped = null;
    this.resuming = null;
  }

  /** The session's process exited: a stopped job is gone too. */
  exited(): Effect {
    this.stopped = null;
    this.unknownAgent = false;
    return this.programEnded();
  }

  private programEnded(): Effect {
    const open = this.now.turn !== 'none';
    this.now = nothingStated();
    this.resuming = null;
    return open ? { set: 'idle' } : null;
  }

  /**
   * The app of the nearest record above `id` (the root record is above every other). Reports of
   * other apps leave no record, so a program of another app in between is skipped.
   */
  private inheritedApp(id: string): App | null {
    let path = id;
    while (path !== '') {
      path = path.slice(0, Math.max(path.lastIndexOf('/'), 0));
      const above = this.now.records.get(path);
      if (above) return above.app;
    }
    return null;
  }

  private clear(id: string, before: StatusState | null, ends: ProgramEnds): Effect {
    const { records } = this.now;
    let app: App | null = null;
    for (const [key, record] of records) {
      if (id !== '' && key !== id && !key.startsWith(`${id}/`)) continue;
      records.delete(key);
      app = record.app;
    }
    // While records are aside, one that finds none tells of an agent too, e.g. at its exit.
    if (app !== null || this.stopped !== null) this.heard();
    if (app === null) return null;
    const after = statedBy(records);
    if (after === before) return null;
    if (before === 'blocked' && this.now.turn === 'question') this.now.turn = 'left';
    if (after !== null) return this.became(after, before);
    this.now.shellsLeft = false;
    // Codex clears around an external editor too, in mid-turn; its end is told by the line's.
    if (app === 'codex' && ends !== 'unknown') return null;
    if (this.now.turn === 'left') return { settle: true };
    if (this.now.turn !== 'running') return null;
    this.closeTurn();
    return { set: 'idle' };
  }

  /** The stated state became `state` (or is `blocked` again). */
  private became(state: StatusState | null, before: StatusState | null): Effect {
    const { turn } = this.now;
    this.now.shellsLeft = false;
    // Only a report gets here with null (a `clear` has its own rules): the records left state
    // nothing together, e.g. children that are `idle`. The status stays.
    if (state === null) return null;
    if (state === 'working') {
      this.now.turn = 'running';
      return { set: state };
    }
    if (state === 'blocked') {
      if (turn !== 'running') this.now.turn = 'question';
      return { set: state };
    }
    this.closeTurn();
    if (turn === 'running' || turn === 'question') return { set: state };
    if (turn === 'left') return { settle: true };
    // An `idle` before the first turn is no news, nor is an old result (`claude attach`).
    return state === 'idle' && (before === 'done' || before === 'error') ? { settle: true } : null;
  }

  private closeTurn(): void {
    this.now.turn = 'none';
    this.now.shellsLeft = false;
  }
}
