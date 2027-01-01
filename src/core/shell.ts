// Default shell per OS, login arguments, the shell override used by tests and the injection of
// the shell-integration scripts (OSC 133 / OSC 7, see ./shell-integration/).
import { accessSync, constants, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, join, posix, win32 } from 'node:path';
import type { Env } from './shell-env';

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

/** The files that a program's name may stand for, in the order in which `findExecutable` tries them. */
function* executableCandidates(name: string, env: Record<string, string | undefined>, platform: NodeJS.Platform, absoluteOnly = false): Generator<string> {
  const pathValue = getEnv(env, 'PATH', platform) ?? '';
  const sep = platform === 'win32' ? ';' : delimiter;
  const joinPath = platform === 'win32' ? win32.join : join;
  const isAbsolute = platform === 'win32' ? win32.isAbsolute : posix.isAbsolute;
  const exts =
    platform === 'win32' ? ['', ...(getEnv(env, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
  for (const dir of pathValue.split(sep)) {
    if (!dir || (absoluteOnly && !isAbsolute(dir))) continue;
    for (const ext of exts) yield joinPath(dir, name + ext);
  }
}

/**
 * Finds an executable on the PATH of `env` (Windows: also tries PATHEXT extensions). With
 * `absoluteOnly`, PATH entries that are not absolute (`.`, `bin`) are skipped, so the result is
 * always an absolute path.
 */
export function findExecutable(
  name: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  absoluteOnly = false,
): string | null {
  for (const candidate of executableCandidates(name, env, platform, absoluteOnly)) {
    try {
      if (!statSync(candidate).isFile()) continue;
      if (platform !== 'win32') accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here.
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

// ---------------------------------------------------------------------------------------------
// Shell choices (`terminal.shell`, `session new --shell`)

/** The named values of a shell choice; any other value is a shell's path or command line. */
export const SHELL_CHOICES = ['default', 'pwsh', 'powershell', 'cmd', 'git-bash', 'wsl'] as const;

export interface ShellChoiceLookup {
  platform?: NodeJS.Platform;
  /** The app's own environment (default: `process.env`). */
  env?: Record<string, string | undefined>;
  /** The captured login-shell environment (macOS/Linux), when known: its PATH is searched first. */
  loginEnv?: Record<string, string | undefined> | null;
  /** Stands in for `default` (the test shell override). */
  override?: ShellSpec;
  /** Finds a program on the PATH of `env`; overridable for tests. */
  findExecutable?: (name: string, env: Record<string, string | undefined>) => string | null;
  /** True when `path` is an existing file that can be started (macOS/Linux: executable); overridable for tests. */
  isFile?: (path: string) => boolean;
}

function startableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Git for Windows' `bash.exe`, found the way VS Code finds it: `Git\bin\bash.exe` under
 * `%ProgramW6432%`, `%ProgramFiles%`, `%ProgramFiles(x86)%` and `%LocalAppData%\Programs`, then
 * next to `git.exe` on the PATH (`Git\cmd\git.exe` or `Git\mingw64\bin\git.exe`). Never a bare
 * `bash` on the PATH, which may be WSL's launcher. Null when none exists.
 */
export function gitBashPath(
  env: Record<string, string | undefined>,
  find: (name: string) => string | null,
  isFile: (path: string) => boolean,
): string | null {
  const candidates: string[] = [];
  for (const key of ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)']) {
    const dir = getEnv(env, key, 'win32');
    if (dir) candidates.push(win32.join(dir, 'Git', 'bin', 'bash.exe'));
  }
  const local = getEnv(env, 'LocalAppData', 'win32');
  if (local) candidates.push(win32.join(local, 'Programs', 'Git', 'bin', 'bash.exe'));
  const git = find('git');
  if (git) {
    const dir = win32.dirname(git);
    candidates.push(win32.join(dir, '..', 'bin', 'bash.exe'));
    // Git\mingw64\bin\git.exe (or mingw32): bash.exe is two folders up, in Git\bin.
    if (/[\\/]mingw(?:32|64)[\\/]bin$/i.test(dir)) candidates.push(win32.join(dir, '..', '..', 'bin', 'bash.exe'));
  }
  return candidates.find((path) => isFile(path)) ?? null;
}

/** What the choice `default` starts (never null): `lookup.override` when given, else `defaultShell()`. */
export function defaultShellChoice(lookup: ShellChoiceLookup = {}): ShellSpec {
  if (lookup.override) return parseShellOverride(lookup.override);
  const platform = lookup.platform ?? process.platform;
  const env = lookup.env ?? process.env;
  const findIn = lookup.findExecutable ?? ((name: string, e: Record<string, string | undefined>) => findExecutable(name, e, platform));
  return defaultShell({ platform, env, findExecutable: (name) => findIn(name, env) });
}

/**
 * The program and arguments of a shell choice, or null when it cannot be found here (a named
 * choice not installed or not on this OS, a missing file or name).
 *
 * - `default`: `lookup.override` when given, else `defaultShell()`.
 * - `pwsh`: PowerShell 7 on the PATH (macOS/Linux: the login env's PATH first), `-NoLogo`
 *   (macOS/Linux: `-l -NoLogo`, a login shell like the default).
 * - `powershell`, `cmd`, `git-bash`, `wsl` (Windows only): Windows PowerShell (`-NoLogo`),
 *   `%ComSpec%`, Git Bash (`--login -i`, see `gitBashPath`), `wsl.exe`.
 * - Anything else is a command line: the whole value when it is an existing file's absolute path
 *   (a path with spaces given alone), else a program and arguments (`splitCommandLine`, quotes for
 *   a path with spaces). A program with a path separator must be an existing absolute path; a bare
 *   name is looked up on the login env's PATH (macOS/Linux, when known), then on `env`'s. Without
 *   arguments it starts as a login shell on macOS/Linux (`-l`); on Windows a PowerShell gets
 *   `-NoLogo`, any other program none. Given arguments are used exactly as given.
 */
export function resolveShellChoice(value: string, lookup: ShellChoiceLookup = {}): ShellSpec | null {
  const platform = lookup.platform ?? process.platform;
  const env = lookup.env ?? process.env;
  // Absolute PATH entries only: a relative one would name a different program per session folder.
  const findIn = lookup.findExecutable ?? ((name: string, e: Record<string, string | undefined>) => findExecutable(name, e, platform, true));
  const isFile = lookup.isFile ?? ((path: string) => startableFile(path, platform));
  const windows = platform === 'win32';
  const loginEnv = windows ? null : (lookup.loginEnv ?? null);
  const find = (name: string): string | null => (loginEnv ? findIn(name, loginEnv) : null) ?? findIn(name, env);
  const systemRoot = getEnv(env, 'SystemRoot', platform) ?? 'C:\\Windows';
  const existing = (path: string): string | null => (isFile(path) ? path : null);
  const spec = (file: string | null, args: string[]): ShellSpec | null => (file === null ? null : { file, args });

  const choice = value.trim();
  switch (choice) {
    case 'default':
      return defaultShellChoice(lookup);
    case 'pwsh':
      // macOS/Linux: a login shell like the default (`-l` must come first), so its profile sets PATH.
      return spec(find('pwsh'), windows ? ['-NoLogo'] : ['-l', '-NoLogo']);
    case 'powershell':
      return windows ? spec(existing(win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')), ['-NoLogo']) : null;
    case 'cmd': {
      // %ComSpec% when it names an existing file, else cmd.exe of the system folder.
      if (!windows) return null;
      const comspec = getEnv(env, 'ComSpec', platform);
      return spec((comspec ? existing(comspec) : null) ?? existing(win32.join(systemRoot, 'System32', 'cmd.exe')), []);
    }
    case 'git-bash':
      return windows ? spec(gitBashPath(env, (name) => findIn(name, env), isFile), ['--login', '-i']) : null;
    case 'wsl':
      return windows ? spec(existing(win32.join(systemRoot, 'System32', 'wsl.exe')), []) : null;
  }

  const absolute = windows ? win32.isAbsolute : posix.isAbsolute;
  let program: string;
  let args: string[];
  if (choice && absolute(choice) && isFile(choice)) {
    program = choice;
    args = [];
  } else {
    const words = splitCommandLine(choice);
    if (words.length === 0) return null;
    [program, ...args] = words as [string, ...string[]];
  }
  let file: string | null;
  if ((windows ? /[\\/]/ : /\//).test(program)) file = absolute(program) ? existing(program) : null;
  else file = find(program);
  if (file === null) return null;
  if (args.length > 0) return { file, args };
  if (!windows) return { file, args: ['-l'] };
  return { file, args: shellKind(file) === 'pwsh' ? ['-NoLogo'] : [] };
}

/**
 * Whether `resolveShellChoice` looks this choice's program up on a PATH (on macOS/Linux the login
 * environment's first): `pwsh`, and a command line whose program is a bare name (not `default`,
 * another named choice, a path, or a whole value naming an existing file).
 */
export function choiceSearchesPath(
  value: string,
  platform: NodeJS.Platform = process.platform,
  isFile: (path: string) => boolean = (path) => startableFile(path, platform),
): boolean {
  const choice = value.trim();
  if (choice === 'pwsh') return true;
  if ((SHELL_CHOICES as readonly string[]).includes(choice)) return false;
  const windows = platform === 'win32';
  if (choice && (windows ? win32.isAbsolute : posix.isAbsolute)(choice) && isFile(choice)) return false;
  const program = splitCommandLine(choice)[0];
  return program !== undefined && !(windows ? /[\\/]/ : /\//).test(program);
}

/** The kind of a shell a session runs (`shellKind`), null for WSL's `bash.exe` (see `isWslBash`). */
export function runningShellKind(file: string, platform: NodeJS.Platform = process.platform): IntegratedShell | null {
  return isWslBash(file, platform) ? null : shellKind(file);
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

/**
 * The arguments a shell may be started with and still get the integration (any other argument
 * starts it as given, without it). PowerShell's are matched without regard to case.
 */
export const KEEPS_INTEGRATION: Readonly<Record<IntegratedShell, readonly string[]>> = {
  zsh: ['-l', '--login', '-i', '--interactive'],
  bash: ['-l', '--login', '-i', '--noprofile', '--norc'],
  fish: ['-l', '--login', '-i', '--interactive'],
  pwsh: ['-NoLogo', '-NoProfile', '-Login', '-l'],
};

/** True for WSL's launcher `bash.exe` in Windows' `System32` (or `Sysnative`) folder: not a bash Mindal can inject. */
export function isWslBash(file: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return false;
  const parts = file.toLowerCase().split(/[\\/]+/);
  const name = parts.pop();
  const folder = parts.pop();
  return (name === 'bash.exe' || name === 'bash') && (folder === 'system32' || folder === 'sysnative');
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
  if (isWslBash(shell.file, platform)) return unchanged;
  const kind = shellKind(shell.file);
  const pathJoin = platform === 'win32' ? win32.join : posix.join;
  const out: Env = { ...env };
  const only = (allowed: readonly string[]) => shell.args.every((a) => allowed.includes(a));
  delete out.MINDAL_NONCE;
  if (nonce !== null && kind !== 'pwsh') out.MINDAL_NONCE = nonce;

  switch (kind) {
    case 'zsh': {
      if (!only(KEEPS_INTEGRATION.zsh)) return unchanged;
      if (env.ZDOTDIR) out.MINDAL_USER_ZDOTDIR = env.ZDOTDIR;
      else delete out.MINDAL_USER_ZDOTDIR;
      out.ZDOTDIR = pathJoin(dir, 'zsh');
      return { file: shell.file, args: [...shell.args], env: out, injected: true };
    }
    case 'bash': {
      if (!only(KEEPS_INTEGRATION.bash)) return unchanged;
      for (const key of ['MINDAL_SHELL_LOGIN', 'MINDAL_SHELL_NOPROFILE', 'MINDAL_SHELL_NORC']) delete out[key];
      if (shell.args.includes('-l') || shell.args.includes('--login')) out.MINDAL_SHELL_LOGIN = '1';
      if (shell.args.includes('--noprofile')) out.MINDAL_SHELL_NOPROFILE = '1';
      if (shell.args.includes('--norc')) out.MINDAL_SHELL_NORC = '1';
      // `--norc` would stop bash from reading the rc file: the script honours it instead. Git Bash
      // (MSYS) reads the Windows path with forward slashes.
      const rcfile = pathJoin(dir, 'bash', 'mindal.bash');
      return { file: shell.file, args: ['--rcfile', platform === 'win32' ? rcfile.replace(/\\/g, '/') : rcfile], env: out, injected: true };
    }
    case 'fish': {
      if (!only(KEEPS_INTEGRATION.fish)) return unchanged;
      const user = env.XDG_DATA_DIRS ?? '';
      out.MINDAL_USER_XDG_DATA_DIRS = user;
      // fish falls back to these when XDG_DATA_DIRS is unset; keep them after Mindal's folder.
      out.XDG_DATA_DIRS = [pathJoin(dir, 'fish'), user || '/usr/local/share:/usr/share'].join(':');
      return { file: shell.file, args: [...shell.args], env: out, injected: true };
    }
    case 'pwsh': {
      const known = KEEPS_INTEGRATION.pwsh.map((a) => a.toLowerCase());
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

/** Commands of sh and cmd.exe themselves with which a line may begin that runs a program later. */
const BUILTINS = new Set(['.', ':', 'call', 'cd', 'chdir', 'command', 'echo', 'eval', 'exec', 'export', 'pushd', 'read', 'set', 'source', 'start', 'trap', 'ulimit', 'umask', 'unset', 'wait']);

/**
 * Commands that sh runs only itself: `exec` in front of one would look for a program of that name
 * (`exec exit 7`), or run one that changes nothing here (macOS has a `/usr/bin/cd`).
 */
const SH_ONLY = new Set([
  '.', ':', 'alias', 'cd', 'command', 'eval', 'exec', 'exit', 'export', 'getopts', 'hash', 'jobs', 'local', 'read', 'readonly', 'return', 'set', 'shift',
  'source', 'times', 'trap', 'type', 'ulimit', 'umask', 'unalias', 'unset', 'wait',
]);

/** Whether an exec session's command line is one command whose first word is the program that runs. */
export function namesItsProgram(command: string, platform: NodeJS.Platform = process.platform): boolean {
  const { program } = execPlan(command, platform);
  return program !== null && !BUILTINS.has(program.toLowerCase());
}

/** What cmd.exe runs itself. */
const CMD_COMMANDS = new Set([
  'assoc', 'break', 'call', 'cd', 'chdir', 'cls', 'color', 'copy', 'date', 'del', 'dir', 'echo', 'endlocal', 'erase', 'exit', 'for', 'ftype', 'goto', 'if',
  'md', 'mkdir', 'mklink', 'move', 'path', 'pause', 'popd', 'prompt', 'pushd', 'rd', 'rem', 'ren', 'rename', 'rmdir', 'set', 'setlocal', 'shift', 'start',
  'time', 'title', 'type', 'ver', 'verify', 'vol',
]);

/**
 * Whether the one program that a command line of cmd.exe names is certainly not there: neither in
 * the folder nor on the PATH of `env` (its relative entries start from the folder), with none of the
 * PATHEXT extensions. False when the line does not simply name a program: a command of cmd.exe itself,
 * a variable, a redirection, a `/` (cmd.exe ends an unquoted name there: `ipconfig/all`); and when the
 * PATH has an entry that cannot be told: a `;` in quotes, a folder relative to a drive (`D:bin`).
 * `stat` is for tests.
 */
export function isMissingOnWindows(command: string, cwd: string, env: Env, stat: (path: string) => { isFile(): boolean } = statSync): boolean {
  const { program } = execPlan(command, 'win32');
  if (program === null || !namesItsProgram(command, 'win32') || /[%^<>@/]/.test(program)) return false;
  if (CMD_COMMANDS.has(/^[a-z]+(?![\w-])/i.exec(program)?.[0].toLowerCase() ?? '')) return false;
  const path = /[\\:]/.test(program) ? win32.resolve(cwd, program) : null;
  let folders: string;
  if (path === null) {
    const entries = (getEnv(env, 'PATH', 'win32') ?? '').split(';').filter(Boolean);
    if (entries.some((entry) => entry.split('"').length % 2 === 0 || /^"?[a-z]:(?![\\/])/i.test(entry))) return false;
    folders = [cwd, ...entries.map((entry) => win32.resolve(cwd, entry.replaceAll('"', '')))].join(';');
  } else folders = win32.dirname(path);
  const name = path === null ? program : win32.basename(path);
  for (const candidate of executableCandidates(name, { ...env, [pathKey(env, 'win32')]: folders }, 'win32')) {
    try {
      if (stat(candidate).isFile()) return false;
    } catch (error) {
      // Any other error is of a file that may be there: cmd.exe runs the aliases of the Microsoft Store, which fail with EACCES here.
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return false;
    }
  }
  return true;
}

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
  /** A string is a raw Windows command line (an array would be quoted again). */
  args: string[] | string;
  /** The program the command starts, when it could be told; checked before running. */
  program: string | null;
}

/**
 * How an exec session runs its command. macOS/Linux: `/bin/sh -c` with a check that prints
 * `mindal: command not found: <program>` and exits 127 when the program is missing, then
 * `exec <command>` (plain `<command>` when it is a compound command, starts with variable
 * assignments or is a command of sh itself, `SH_ONLY`). Windows: `cmd.exe /d /s /c "<command>"`.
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
  const canExec = !compound && assignments === 0 && !SH_ONLY.has(first!);
  lines.push(canExec ? `exec ${command}` : command);
  return { file: '/bin/sh', args: ['-c', lines.join('\n')], program };
}
