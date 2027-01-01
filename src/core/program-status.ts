// The Program Status Protocol (OSC 7501, revision 0.4), by which a program tells its terminal what
// it is doing: `parseProgramStatus` reads a report, `PROGRAM_STATUS_REPLY` answers the support
// query, and `ProgramStatus` keeps what the programs of one session stated and says what that means
// for the session's status. Only Claude Code, Codex and Kiro CLI set a status; other programs'
// reports are ignored. No Node APIs, no I/O.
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

type App = 'claude-code' | 'codex' | 'kiro-cli';

const isApp = (app: string | null): app is App => app === 'claude-code' || app === 'codex' || app === 'kiro-cli';

/** Whether the app states its state again after every `fg`, so that it may be an old one; Claude Code states only changes. */
const statesAgain = (app: App | undefined): boolean => app === 'codex' || app === 'kiro-cli';

/** What the program at the terminal stated. */
interface Stated {
  /** The records by id, the least recently updated first. */
  records: Map<string, { state: StatusState; app: App }>;
  /**
   * The agent's turn: `question` (it only asked so far, e.g. whether to trust the folder), `running`,
   * `left` (a question cleared without another statement), or `unknown` (a job resumed whose
   * records were not kept: it may be an agent in mid-turn).
   */
  turn: 'none' | 'question' | 'running' | 'left' | 'unknown';
  /** A Stop hook said that only background shells are left: the next root `working` ends the turn. */
  shellsLeft: boolean;
}

const MAX_RECORDS = 64;

const nothingStated = (): Stated => ({ records: new Map(), turn: 'none', shellsLeft: false });

/** The state the records state together, or null. */
function statedBy(records: Stated['records']): StatusState | null {
  const states = [...records.values()].map((record) => record.state);
  if (states.includes('blocked')) return 'blocked';
  return records.get('')?.state ?? (states.includes('working') ? 'working' : null);
}

/** The states one session's programs stated, and what they mean for its status. */
export class ProgramStatus {
  private now = nothingStated();
  /** How many jobs are stopped (Ctrl+Z) in this shell. */
  private stoppedJobs = 0;
  /** What the stopped job had stated while there is exactly one: with more the shell does not say which one an `fg` resumes. */
  private aside: Stated | null = null;
  /** An `fg` resumed a job, and nothing was stated since: the job may not exist. Holds the count and `aside` as they were before. */
  private resuming: { stoppedJobs: number; aside: Stated | null } | null = null;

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
    this.resuming = null;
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
   * Kiro has no hooks of Mindal's, and states nothing at its exit after a `done` or `error`: outside
   * its turn a hook is another agent's, started after it, so what Kiro stated is forgotten.
   * `shellsLeft`: a Stop hook that names background shells and nothing else.
   */
  hook(state: StatusState, shellsLeft = false): boolean {
    if (this.now.turn === 'none' && this.now.records.get('')?.app === 'kiro-cli') this.now = nothingStated();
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
    }
    if (state === 'done' || state === 'error' || state === 'idle') this.closeTurn();
    return true;
  }

  /**
   * The shell runs `fg` or `%…`: a stopped job goes on, maybe one that was not counted (`claude; ls`
   * ends as its last command does). Whether it exists shows only at the line's end; when it does
   * not, a status set here stays.
   */
  resumed(): Effect {
    this.resuming = { stoppedJobs: this.stoppedJobs, aside: this.aside };
    this.stoppedJobs = Math.max(this.stoppedJobs - 1, 0);
    this.now = this.aside ?? { ...nothingStated(), turn: 'unknown' };
    this.aside = null;
    const stated = statedBy(this.now.records);
    const open = this.now.turn === 'running' || this.now.turn === 'question';
    return open && (stated === 'working' || stated === 'blocked') ? { set: stated } : null;
  }

  /** The shell's command line ended. An `fg` that ended as `noJob` had a job after all if one stated something since. */
  lineEnded(how: LineEnd): Effect {
    if (how === 'stopped') {
      this.stoppedJobs++;
      this.aside = this.stoppedJobs === 1 ? this.now : null;
    } else if (how === 'noJob' && this.resuming) {
      ({ stoppedJobs: this.stoppedJobs, aside: this.aside } = this.resuming);
    } else {
      return this.programEnded();
    }
    this.now = nothingStated();
    this.resuming = null;
    return null;
  }

  /** The session's process exited: the stopped jobs are gone too. */
  exited(): Effect {
    this.stoppedJobs = 0;
    this.aside = null;
    return this.programEnded();
  }

  private programEnded(): Effect {
    const { turn } = this.now;
    this.now = nothingStated();
    this.resuming = null;
    return turn === 'none' || turn === 'unknown' ? null : { set: 'idle' };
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
    if (app === null) return null;
    this.resuming = null;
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
    if (turn === 'unknown') return statesAgain(this.now.records.get('')?.app) ? { settle: true } : { set: state };
    // An `idle` before the first turn is no news, nor is an old result (`claude attach`).
    return state === 'idle' && (before === 'done' || before === 'error') ? { settle: true } : null;
  }

  private closeTurn(): void {
    this.now.turn = 'none';
    this.now.shellsLeft = false;
  }
}
