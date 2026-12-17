// Default shell per OS, login arguments, the shell override used by tests and the injection of
// the shell-integration scripts (OSC 133 / OSC 7, see ./shell-integration/).
import { accessSync, constants, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, join, posix, win32 } from 'node:path';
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

/**
 * Splits a command line into words as the shell that runs an exec command reads them, without
 * expansions. macOS/Linux (`/bin/sh`): single quotes, double quotes and backslash escapes, outside
 * single quotes; inside double quotes a backslash escapes only `$`, `` ` ``, `"`, `\` and a
 * newline, and a backslash-newline is removed. Windows (`cmd.exe`): quotes only, a backslash is a
 * path separator.
 */
export function splitShellWords(line: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') return splitCommandLine(line);
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    const next = line[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && next !== undefined && '$`"\\\n'.includes(next)) {
        i++;
        if (next !== '\n') word += next;
      } else word += c;
    } else if (c === '\\' && next === '\n') {
      i++; // line continuation
    } else if (c === '\\') {
      inWord = true;
      if (next !== undefined) i++;
      word += next ?? c;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      inWord = true;
      if (c === '"' || c === "'") quote = c;
      else word += c;
    }
  }
  if (inWord) words.push(word);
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

/**
 * The default session shell: the user's login shell with `-l` on macOS/Linux; on Windows `pwsh`
 * when installed, else Windows PowerShell.
 */
export function defaultShell(lookup: ShellLookup = {}): ShellSpec {
  const platform = lookup.platform ?? process.platform;
  const env = lookup.env ?? process.env;
  if (platform !== 'win32') {
    const file = userShell(env);
    // Every common shell (sh, bash, zsh, fish, ksh, dash, csh, tcsh) accepts `-l`.
    return { file, args: ['-l'] };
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
// Shell integration

export type IntegratedShell = 'zsh' | 'bash' | 'fish' | 'pwsh';

/** The shell kind of a program path (`/bin/zsh`, `pwsh.exe`, …), or null when unsupported. */
export function shellKind(file: string): IntegratedShell | null {
  const name = (file.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
  if (name === 'zsh' || name === 'bash' || name === 'fish') return name;
  if (name === 'pwsh' || name === 'powershell') return 'pwsh';
  return null;
}

export interface IntegratedSpawn {
  file: string;
  args: string[];
  env: Env;
  /** True when the scripts are injected (the shell reports its prompt with OSC 133). */
  injected: boolean;
}

/**
 * Changes a shell's arguments and environment so it loads the shell-integration scripts installed
 * in `dir` (see `installShellIntegration`) after the user's own startup files. Only plain
 * interactive starts are changed: a shell given other arguments (a script, `-c`, `-f`, …) or an
 * unsupported shell is returned as is with `injected: false`. `env` is not modified.
 *
 * - zsh: `ZDOTDIR` points to `<dir>/zsh`, whose startup files load the user's ones from
 *   `MINDAL_USER_ZDOTDIR` (empty: HOME) and put ZDOTDIR back.
 * - bash: `--rcfile <dir>/bash/mindal.bash` instead of `-l`; the script loads the login files
 *   (`MINDAL_SHELL_LOGIN`) or `~/.bashrc`, honouring `--noprofile` / `--norc`.
 * - fish: `<dir>/fish` first on `XDG_DATA_DIRS` (a vendor conf file), the user's value kept in
 *   `MINDAL_USER_XDG_DATA_DIRS`.
 * - PowerShell: `-NoExit -Command` that loads the script after the profiles.
 *
 * `nonce`, the secret the scripts send with each command line (OSC 633 E), goes to an injected
 * shell in `MINDAL_NONCE`, which each script reads and unsets before the user's startup files run
 * (the shell's own system files that come first, such as `/etc/zshenv`, Debian's
 * `/etc/bash.bashrc` or fish `conf.d` snippets sorted before Mindal's, still see it); PowerShell
 * reads its profiles before any of its own command, so it gets it in the `-Command` text instead,
 * out of the profiles' and their programs' environment (the process table shows that text to the
 * user's own processes). The user's commands and their programs never get it.
 */
export function shellIntegration(
  shell: ShellSpec,
  env: Env,
  dir: string,
  platform: NodeJS.Platform = process.platform,
  nonce: string | null = null,
): IntegratedSpawn {
  const unchanged: IntegratedSpawn = { file: shell.file, args: [...shell.args], env: { ...env }, injected: false };
  const kind = shellKind(shell.file);
  const pathJoin = platform === 'win32' ? win32.join : posix.join;
  const out: Env = { ...env };
  const only = (allowed: string[]) => shell.args.every((a) => allowed.includes(a));
  delete out.MINDAL_NONCE;
  if (nonce !== null && kind !== 'pwsh') out.MINDAL_NONCE = nonce;

  switch (kind) {
    case 'zsh': {
      if (!only(['-l', '--login', '-i', '--interactive'])) return unchanged;
      if (env.ZDOTDIR) out.MINDAL_USER_ZDOTDIR = env.ZDOTDIR;
      else delete out.MINDAL_USER_ZDOTDIR;
      out.ZDOTDIR = pathJoin(dir, 'zsh');
      return { file: shell.file, args: [...shell.args], env: out, injected: true };
    }
    case 'bash': {
      if (!only(['-l', '--login', '-i', '--noprofile', '--norc'])) return unchanged;
      for (const key of ['MINDAL_SHELL_LOGIN', 'MINDAL_SHELL_NOPROFILE', 'MINDAL_SHELL_NORC']) delete out[key];
      if (shell.args.includes('-l') || shell.args.includes('--login')) out.MINDAL_SHELL_LOGIN = '1';
      if (shell.args.includes('--noprofile')) out.MINDAL_SHELL_NOPROFILE = '1';
      if (shell.args.includes('--norc')) out.MINDAL_SHELL_NORC = '1';
      // `--norc` would stop bash from reading the rc file: the script honours it instead.
      return { file: shell.file, args: ['--rcfile', pathJoin(dir, 'bash', 'mindal.bash')], env: out, injected: true };
    }
    case 'fish': {
      if (!only(['-l', '--login', '-i', '--interactive'])) return unchanged;
      const user = env.XDG_DATA_DIRS ?? '';
      out.MINDAL_USER_XDG_DATA_DIRS = user;
      // fish falls back to these when XDG_DATA_DIRS is unset; keep them after Mindal's folder.
      out.XDG_DATA_DIRS = [pathJoin(dir, 'fish'), user || '/usr/local/share:/usr/share'].join(':');
      return { file: shell.file, args: [...shell.args], env: out, injected: true };
    }
    case 'pwsh': {
      const known = ['-nologo', '-noprofile', '-login', '-l'];
      if (!shell.args.every((a) => known.includes(a.toLowerCase()))) return unchanged;
      const script = pathJoin(dir, 'pwsh', 'mindal.ps1').replace(/'/g, "''");
      // A script block made from the file's text is not subject to the execution policy.
      const command = `try { . ([scriptblock]::Create([IO.File]::ReadAllText('${script}'))) } catch {}`;
      const withNonce = nonce === null ? command : `$global:__MindalNonce = '${nonce.replace(/'/g, "''")}'; ${command}`;
      return { file: shell.file, args: [...shell.args, '-NoExit', '-Command', withNonce], env: out, injected: true };
    }
    default:
      return unchanged;
  }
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
  const words = splitShellWords(command, platform);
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
