// Default shell per OS, login arguments and the shell override used by tests.
// Shell-integration injection (OSC 133 / OSC 7 scripts) is added in Task 4.
import { accessSync, constants, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, join, win32 } from 'node:path';
import type { Env } from './pty-backend';

/** A program and its arguments. */
export interface ShellSpec {
  file: string;
  args: string[];
}

export interface ShellLookup {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  /** Finds a program on PATH; overridable for tests. */
  findExecutable?: (name: string) => string | null;
}

/** Splits a command line into words, honouring single and double quotes (no escapes). */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  const re = /(?:[^\s"']+|"[^"]*"|'[^']*')+/g;
  for (const match of line.matchAll(re)) words.push(match[0].replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
  return words;
}

/** A shell override (a command line, or a program and its arguments) as a program and its exact arguments. */
export function parseShellOverride(value: string | ShellSpec): ShellSpec {
  if (typeof value !== 'string') return { file: value.file, args: [...value.args] };
  const [file, ...args] = splitCommandLine(value.trim());
  if (!file) throw new Error('The shell override is empty');
  return { file, args };
}

function getEnv(env: Record<string, string | undefined>, key: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[key];
  const found = Object.keys(env).find((k) => k.toUpperCase() === key.toUpperCase());
  return found === undefined ? undefined : env[found];
}

/** Finds an executable on the PATH of `env` (Windows: also tries PATHEXT extensions). */
export function findExecutable(
  name: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathValue = getEnv(env, 'PATH', platform) ?? '';
  const sep = platform === 'win32' ? ';' : delimiter;
  const joinPath = platform === 'win32' ? win32.join : join;
  const exts =
    platform === 'win32' ? ['', ...(getEnv(env, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
  for (const dir of pathValue.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = joinPath(dir, name + ext);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== 'win32') accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

/** The user's login shell on macOS/Linux: `$SHELL`, else the account's shell, else `/bin/sh`. */
export function userShell(env: Record<string, string | undefined> = process.env): string {
  if (env.SHELL) return env.SHELL;
  try {
    const shell = userInfo().shell;
    if (shell) return shell;
  } catch {
    // No passwd entry.
  }
  return '/bin/sh';
}

/** Arguments that make a shell a login shell (macOS/Linux). */
export function loginArgs(_file: string): string[] {
  // Every common shell (sh, bash, zsh, fish, ksh, dash, csh, tcsh) accepts `-l`.
  return ['-l'];
}

/**
 * The default session shell: the user's login shell with `-l` on macOS/Linux; on Windows `pwsh`
 * when installed, else Windows PowerShell.
 */
export function defaultShell(lookup: ShellLookup = {}): ShellSpec {
  const platform = lookup.platform ?? process.platform;
  const env = lookup.env ?? process.env;
  if (platform !== 'win32') {
    const file = userShell(env);
    return { file, args: loginArgs(file) };
  }
  const find = lookup.findExecutable ?? ((name: string) => findExecutable(name, env, platform));
  const pwsh = find('pwsh');
  if (pwsh) return { file: pwsh, args: ['-NoLogo'] };
  const systemRoot = getEnv(env, 'SystemRoot', platform) ?? 'C:\\Windows';
  return { file: win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo'] };
}

/** The shell for new sessions: the override when given (used as is), else the default shell. */
export function resolveShell(override?: string | ShellSpec, lookup: ShellLookup = {}): ShellSpec {
  return override ? parseShellOverride(override) : defaultShell(lookup);
}

/** The PATH key of an environment (`Path` on Windows is common). */
export function pathKey(env: Env, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return 'PATH';
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path';
}

// ---------------------------------------------------------------------------------------------
// Exec sessions

const RESERVED_WORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', '{', '}', '!', 'function', 'select', 'time', '[[']);

/** Quotes a string for POSIX sh. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** True when the command line has an unquoted control operator (`;`, `&`, `|`, `(`, `)`, newline). */
function hasControlOperator(command: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"') i++;
      continue;
    }
    if (c === '\\') i++;
    else if (c === '"' || c === "'") quote = c;
    else if (';&|()\n`'.includes(c)) return true;
  }
  return false;
}

export interface ExecPlan {
  file: string;
  /** A string is a raw Windows command line (node-pty would re-quote an array). */
  args: string[] | string;
  /** The program the command starts, when it could be told; checked before running. */
  program: string | null;
}

/**
 * How an exec session runs its command. macOS/Linux: `/bin/sh -c` with a check that prints
 * `mindal: command not found: <program>` and exits 127 when the program is missing, then
 * `exec <command>` (plain `<command>` when it is a compound command or starts with variable
 * assignments). Windows: `cmd.exe /d /s /c "<command>"`.
 */
export function execPlan(command: string, platform: NodeJS.Platform = process.platform, env: Env = {}): ExecPlan {
  const words = splitCommandLine(command);
  const assignments = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  const first = assignments >= 0 ? words[assignments]! : null;
  const compound = hasControlOperator(command) || (first !== null && RESERVED_WORDS.has(first));
  const program = first !== null && !compound && !/[$`*?[\]{}~]/.test(first) ? first : null;

  if (platform === 'win32') {
    const comspec = getEnv(env, 'ComSpec', platform) ?? 'cmd.exe';
    return { file: comspec, args: `/d /s /c "${command}"`, program };
  }
  const lines: string[] = [];
  if (program !== null) {
    const message = shQuote(`mindal: command not found: ${program}`);
    lines.push(`command -v ${shQuote(program)} >/dev/null 2>&1 || { printf '%s\\n' ${message} >&2; exit 127; }`);
  }
  lines.push(!compound && assignments === 0 ? `exec ${command}` : command);
  return { file: '/bin/sh', args: ['-c', lines.join('\n')], program };
}
