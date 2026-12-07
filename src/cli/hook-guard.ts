// `mindal status set --hook`: whether a Claude Code hook may change its session's status.
// A `claude` started by another Claude Code in the same session (e.g. `claude -p` run by the Bash
// tool) inherits `MINDAL_SESSION_ID`, and its hooks would report `done` for the outer agent that
// is still working. Like agterm's Claude status script, the hook walks its parent processes up to
// the session's root process (the one whose parent is Mindal, `MINDAL_APP_PID`) and stays silent
// when it finds two or more separate `claude` runs on the way. A `claude` whose parent is a
// `claude` directly belongs to the same run: the observed case is `claude rc`, which starts its
// sessions as `claude --print --sdk-url …` children; an agent's own nested `claude` always has a
// shell (the Bash tool's) in between. A native interactive `claude` is a single process.
// A process that inherited the session's variables but left Mindal's process tree (tmux, screen
// or nohup started in a session re-parent to pid 1) is outside Mindal: its hooks stay silent too.
// If the chain cannot be read, the hook reports; on Windows it always reports (unverified there).
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

type Env = Record<string, string | undefined>;

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** The `ps` command column: `comm` on macOS (the executable's path), `args` elsewhere. */
  command: string;
  /** The command line (`args`) on macOS, read only for a JS runtime in the chain. */
  args?: string;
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

/** JS runtimes that run Claude Code's npm package. */
const JS_RUNTIMES = new Set(['node', 'nodejs', 'bun']);
/** The npm package's entry script. */
const CLAUDE_CODE_SCRIPT = /(^|\/)@anthropic-ai\/claude-code\/cli\.js$/;

/** The program of a `ps` command column: the path (`comm`) or the first word (`args`). */
function programOf(command: string, column: 'comm' | 'args'): string {
  return column === 'comm' ? command : (command.split(/\s+/)[0] ?? '');
}

/** Whether the process is a JS runtime (whose script may be Claude Code). */
export function isJsRuntime(command: string, column: 'comm' | 'args'): boolean {
  return JS_RUNTIMES.has(basename(programOf(command, column)));
}

/**
 * Whether a process is Claude Code: an executable named `claude` (also through a symlink such as
 * `~/.local/bin/claude`), one of the native installer's versioned binaries
 * (`…/claude/versions/2.1.337`), or a JS runtime (`node`, `bun`) whose script is `…/claude` or
 * the npm package's `@anthropic-ai/claude-code/cli.js` (the npm install, `npx`). `column` says
 * whether `command` is a path (`comm`) or a command line (`args`, whose first word is the
 * program); `args` is the command line for the `comm` case (without it a runtime is not
 * recognized). The script is the first argument that is not an option, and a script path with
 * spaces is not recognized.
 */
export function isClaudeProcess(command: string, column: 'comm' | 'args', args?: string): boolean {
  const program = programOf(command, column);
  if (/(^|\/)claude\/versions\/[^/]+$/.test(program)) return true;
  if (basename(program) === 'claude') return true;
  const line = column === 'args' ? command : args;
  if (line === undefined || !isJsRuntime(command, column)) return false;
  const script = line.split(/\s+/).slice(1).find((word) => word !== '' && !word.startsWith('-'));
  return script !== undefined && (basename(script) === 'claude' || CLAUDE_CODE_SCRIPT.test(script));
}

/**
 * The processes from `startPid` (itself included) up to the session's root process: the one
 * whose parent is `appPid` (or the top of the chain when `appPid` is unknown). `outside` when
 * `appPid` is known but the walk reaches pid 1 or a self-parented process without meeting it (the
 * process left Mindal's tree); null when the chain cannot be read (a process in it is missing
 * from the table).
 */
export function sessionChain(table: Map<number, ProcessInfo>, startPid: number, appPid?: number): ProcessInfo[] | 'outside' | null {
  const chain: ProcessInfo[] = [];
  let pid = startPid;
  for (let step = 0; step < 512; step++) {
    if (pid === appPid) return chain;
    if (pid <= 1) return appPid === undefined ? chain : 'outside';
    const info = table.get(pid);
    if (!info) return null;
    chain.push(info);
    if (info.ppid === appPid) return chain;
    if (info.ppid === pid) return appPid === undefined ? chain : 'outside';
    pid = info.ppid;
  }
  return null;
}

/** The number of separate `claude` runs in a chain: a `claude` whose parent is a `claude` counts with it. */
export function countClaudeRuns(chain: ProcessInfo[], column: 'comm' | 'args'): number {
  let runs = 0;
  let previousWasClaude = false;
  for (const info of chain) {
    const claude = isClaudeProcess(info.command, column, info.args);
    if (claude && !previousWasClaude) runs++;
    previousWasClaude = claude;
  }
  return runs;
}

/** `sessionChain` then `countClaudeRuns`: the separate `claude` runs up to the session root. */
export function claudeRunsInChain(table: Map<number, ProcessInfo>, startPid: number, column: 'comm' | 'args', appPid?: number): number | 'outside' | null {
  const chain = sessionChain(table, startPid, appPid);
  return Array.isArray(chain) ? countClaudeRuns(chain, column) : chain;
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

/** Whether a hook's `status set` should reach Mindal: false for a nested `claude` and outside Mindal. */
export function hookShouldReport(options: HookGuardOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return true;
  const env = options.env ?? process.env;
  const column = psColumn(platform);
  const readTable = options.readTable ?? readProcessTable;
  let table: Map<number, ProcessInfo>;
  try {
    table = parseProcessTable(readTable(column));
  } catch {
    return true;
  }
  const appPid = Number(env.MINDAL_APP_PID);
  const chain = sessionChain(table, options.startPid ?? process.ppid, Number.isInteger(appPid) && appPid > 1 ? appPid : undefined);
  if (chain === null) return true;
  if (chain === 'outside') return false;
  // macOS `comm` shows a JS runtime as `node`: its command line tells whether it runs Claude Code.
  if (column === 'comm' && chain.some((info) => isJsRuntime(info.command, column))) {
    try {
      const args = parseProcessTable(readTable('args'));
      for (const info of chain) info.args = args.get(info.pid)?.command;
    } catch {
      // Without the command lines a runtime does not count as claude.
    }
  }
  return countClaudeRuns(chain, column) < 2;
}
