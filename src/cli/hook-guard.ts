// `mindal status set --hook`: whether a Claude Code or Codex hook may change its session's status.
// An agent started by another agent in the same session (e.g. `claude -p` or `codex exec` run by
// Claude Code's Bash tool, or a `claude` run by Codex or Kiro CLI) inherits `MINDAL_SESSION_ID`, and
// its hooks would report `done` for the outer agent that is still working. Like agterm's Claude
// status script, the hook walks its parent processes up to the session's root process (the one whose
// parent is Mindal, `MINDAL_APP_PID`) and stays silent when it finds two or more separate agent
// runs (Claude Code, Codex or Kiro CLI) on the way. Two agent processes in a row are the same run
// only in the observed cases: a `claude` directly under a `claude` (`claude rc` starts its sessions as
// `claude --print --sdk-url …` children) and the native `codex` directly under Codex's npm
// launcher (`node …/@openai/codex/bin/codex.js`). Any other agent process starts a run, also one
// directly under another agent: Codex runs a tool command as `[shell, "-lc", cmd]` through its
// sandbox wrappers (`sandbox-exec`, `codex-linux-sandbox`), each of which execs the next, and a
// shell execs a single simple `-c` command, so no shell is left between Codex and a `claude` or
// `codex` it starts. A native interactive `claude` or `codex` is a single process. Kiro CLI has no
// hooks of Mindal's, but an agent it starts is nested; its `kiro-cli` counts, and the `bun` and
// `node` of its runtime below it run no agent's script, so a Kiro is one run.
// A process that inherited the session's variables but left Mindal's process tree (tmux, screen
// or nohup started in a session re-parent to pid 1; Codex's shared background app-server, which
// runs hooks of sessions started anywhere) is outside Mindal: its hooks stay silent too.
// If the chain cannot be read, the hook reports; on Windows it always reports (unverified there).
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { parsePsOutput, psTableArgs } from '../core/process-table';
import type { EnvVars } from '../core/shell-env';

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

/** Parses `ps -A -ww -o pid=,ppid=,<column>=` output (`parsePsOutput`), keyed by pid. */
export function parseProcessTable(output: string): Map<number, ProcessInfo> {
  const table = new Map<number, ProcessInfo>();
  for (const { pid, ppid, commandLine } of parsePsOutput(output)) table.set(pid, { pid, ppid, command: commandLine });
  return table;
}

/** JS runtimes that run Claude Code's or Codex's npm package. */
const JS_RUNTIMES = new Set(['node', 'nodejs', 'bun']);
/** Claude Code's npm package's entry script. */
const CLAUDE_CODE_SCRIPT = /(^|\/)@anthropic-ai\/claude-code\/cli\.js$/;
/** Codex's npm package's launcher script (it starts the native `codex` binary). */
const CODEX_SCRIPT = /(^|\/)@openai\/codex\/bin\/codex\.js$/;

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
  const script = runtimeScript(command, column, args);
  return script !== undefined && (basename(script) === 'claude' || CLAUDE_CODE_SCRIPT.test(script));
}

/**
 * The script a JS runtime runs: the first argument of its command line that is not an option.
 * Undefined when the process is no JS runtime or its command line is unknown (`comm` without `args`).
 */
function runtimeScript(command: string, column: 'comm' | 'args', args?: string): string | undefined {
  const line = column === 'args' ? command : args;
  if (line === undefined || !isJsRuntime(command, column)) return undefined;
  return line.split(/\s+/).slice(1).find((word) => word !== '' && !word.startsWith('-'));
}

/**
 * Whether a process is OpenAI's Codex CLI: an executable named `codex` (the npm and Homebrew
 * installs' `…/vendor/<triple>/…/codex` (`…/bin/codex` or `…/codex/codex`) or a link to it, the desktop app's
 * `…/CodexCLI.app/Contents/MacOS/codex`), or a JS runtime whose script is `…/codex` or the npm
 * package's launcher `@openai/codex/bin/codex.js`. Helpers such as `codex-linux-sandbox` are not
 * Codex runs. `column` and `args` as for `isClaudeProcess`.
 */
export function isCodexProcess(command: string, column: 'comm' | 'args', args?: string): boolean {
  return isNativeCodex(command, column) || isCodexLauncher(command, column, args);
}

/** Whether a process is the native `codex` executable (not a JS runtime running a script). */
function isNativeCodex(command: string, column: 'comm' | 'args'): boolean {
  return basename(programOf(command, column)) === 'codex';
}

/** Whether a process is Codex's npm launcher: a JS runtime whose script is `…/codex` or `@openai/codex/bin/codex.js`. */
function isCodexLauncher(command: string, column: 'comm' | 'args', args?: string): boolean {
  const script = runtimeScript(command, column, args);
  return script !== undefined && (basename(script) === 'codex' || CODEX_SCRIPT.test(script));
}

/**
 * Whether a process is Kiro CLI: an executable named `kiro-cli`. The `bun` and `node` it starts from
 * its runtime folder (`…/kiro-cli/runtime/<version>/`) are not: they belong to its run.
 */
export function isKiroProcess(command: string, column: 'comm' | 'args'): boolean {
  return basename(programOf(command, column)) === 'kiro-cli';
}

/** Whether a process is an agent that Mindal shows a status for: Claude Code, Codex or Kiro CLI. */
export function isAgentProcess(command: string, column: 'comm' | 'args', args?: string): boolean {
  return isClaudeProcess(command, column, args) || isCodexProcess(command, column, args) || isKiroProcess(command, column);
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

/**
 * Whether an agent process continues the run of its agent child: a `claude` directly under a
 * `claude` (`claude rc`), or Codex's npm launcher directly above the native `codex` it starts.
 */
function continuesRun(child: ProcessInfo, parent: ProcessInfo, column: 'comm' | 'args'): boolean {
  if (isClaudeProcess(child.command, column, child.args) && isClaudeProcess(parent.command, column, parent.args)) return true;
  return isNativeCodex(child.command, column) && isCodexLauncher(parent.command, column, parent.args);
}

/**
 * The number of separate agent runs (Claude Code, Codex or Kiro CLI) in a chain (listed from the
 * start up): every agent process starts a run, except one that continues the run of the process right below
 * it (`continuesRun`).
 */
export function countAgentRuns(chain: ProcessInfo[], column: 'comm' | 'args'): number {
  let runs = 0;
  let child: ProcessInfo | undefined;
  for (const info of chain) {
    if (isAgentProcess(info.command, column, info.args) && !(child !== undefined && continuesRun(child, info, column))) runs++;
    child = info;
  }
  return runs;
}

export interface HookGuardOptions {
  env?: EnvVars;
  platform?: NodeJS.Platform;
  /** The hook process's parent (the shell Claude Code or Codex ran the hook command in). */
  startPid?: number;
  /** Reads `ps -A -ww -o pid=,ppid=,<column>=`; throws when `ps` fails. */
  readTable?: (column: 'comm' | 'args') => string;
}

function readProcessTable(column: 'comm' | 'args'): string {
  return execFileSync('ps', psTableArgs(column), { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
}

/** Whether a hook's `status set` should reach Mindal: false for a nested agent and outside Mindal. */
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
  // macOS `comm` shows a JS runtime as `node`: its command line tells whether it runs an agent.
  if (column === 'comm' && chain.some((info) => isJsRuntime(info.command, column))) {
    try {
      const args = parseProcessTable(readTable('args'));
      for (const info of chain) info.args = args.get(info.pid)?.command;
    } catch {
      // Without the command lines a runtime does not count as an agent.
    }
  }
  return countAgentRuns(chain, column) < 2;
}
