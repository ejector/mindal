// `mindal status set --hook`: whether a Claude Code hook may change its session's status.
// A `claude` started by another Claude Code in the same session (e.g. `claude -p` run by the Bash
// tool) inherits `MINDAL_SESSION_ID`, and its hooks would report `done` for the outer agent that
// is still working. Like agterm's Claude status script, the hook walks its parent processes up to
// the session's root process (the one whose parent is Mindal, `MINDAL_APP_PID`) and stays silent
// when it finds two or more separate `claude` processes on the way (a `claude` that starts another
// `claude` directly, as the native installer's launcher does, counts as one).
// If the chain cannot be read, the hook reports; on Windows it always reports (unverified there).
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

type Env = Record<string, string | undefined>;

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** The `ps` command column: `comm` on macOS (the executable's path), `args` elsewhere. */
  command: string;
}

/** The `ps` column read on this platform: macOS `comm` is the full executable path; Linux's is a 15-character name. */
export function psColumn(platform: NodeJS.Platform = process.platform): 'comm' | 'args' {
  return platform === 'darwin' ? 'comm' : 'args';
}

/** Parses `ps -A -o pid=,ppid=,<column>=` output. */
export function parseProcessTable(output: string): Map<number, ProcessInfo> {
  const table = new Map<number, ProcessInfo>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    table.set(pid, { pid, ppid: Number(match[2]), command: match[3]!.trim() });
  }
  return table;
}

/**
 * Whether a process is Claude Code: an executable named `claude` (also through a symlink such as
 * `~/.local/bin/claude`), or one of the native installer's versioned binaries
 * (`…/claude/versions/2.1.337`). `column` says whether `command` is a path (`comm`) or a command
 * line (`args`, whose first word is the program).
 */
export function isClaudeProcess(command: string, column: 'comm' | 'args'): boolean {
  const program = column === 'comm' ? command : (command.split(/\s+/)[0] ?? '');
  if (/(^|\/)claude\/versions\/[^/]+$/.test(program)) return true;
  return basename(program) === 'claude';
}

/**
 * The number of separate `claude` runs among the ancestors of `startPid` (itself included), up to
 * the session's root process: the one whose parent is `appPid` (or the top of the chain when
 * `appPid` is unknown). Consecutive `claude` processes count as one. Null when the chain cannot be
 * read (a process in it is missing from the table).
 */
export function claudeRunsInChain(table: Map<number, ProcessInfo>, startPid: number, column: 'comm' | 'args', appPid?: number): number | null {
  let runs = 0;
  let previousWasClaude = false;
  let pid = startPid;
  for (let step = 0; step < 512; step++) {
    if (pid <= 1 || pid === appPid) return runs;
    const info = table.get(pid);
    if (!info) return null;
    const claude = isClaudeProcess(info.command, column);
    if (claude && !previousWasClaude) runs++;
    previousWasClaude = claude;
    if (info.ppid === appPid || info.ppid === pid) return runs;
    pid = info.ppid;
  }
  return null;
}

export interface HookGuardOptions {
  env?: Env;
  platform?: NodeJS.Platform;
  /** The hook process's parent (the shell Claude Code ran the hook command in). */
  startPid?: number;
  /** Reads `ps -A -o pid=,ppid=,<column>=`; throws when `ps` fails. */
  readTable?: (column: 'comm' | 'args') => string;
}

function readProcessTable(column: 'comm' | 'args'): string {
  return execFileSync('ps', ['-A', '-o', `pid=,ppid=,${column}=`], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
}

/** Whether a hook's `status set` should reach Mindal: false only for a nested `claude`. */
export function hookShouldReport(options: HookGuardOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return true;
  const env = options.env ?? process.env;
  const column = psColumn(platform);
  let table: Map<number, ProcessInfo>;
  try {
    table = parseProcessTable((options.readTable ?? readProcessTable)(column));
  } catch {
    return true;
  }
  const appPid = Number(env.MINDAL_APP_PID);
  const runs = claudeRunsInChain(table, options.startPid ?? process.ppid, column, Number.isInteger(appPid) && appPid > 1 ? appPid : undefined);
  return runs === null || runs < 2;
}
