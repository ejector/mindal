// The programs that would be lost with a session's shell although its prompt is there: jobs in the
// background and stopped ones, besides the program in the foreground. On macOS and Linux from `ps`,
// on Windows from `mindal-host --programs`. The quit question asks for them; the close question
// only for the foreground (`ProcessTree.foreground`).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { foregroundOf, programName, sharedPsReader, type ForegroundRow } from './process-tree';
import { isWslBash, shellKind } from './shell';

export interface JobRow extends ForegroundRow {
  ppid: number;
  /** The terminal as `ps` names it. */
  tty: string;
  /** The process has ended, and its parent has not asked how yet. */
  isDefunct: boolean;
}

/** The rows of a `ps -A -o pid=,ppid=,pgid=,tpgid=,tty=,stat=,comm=` output. */
export function parseJobTable(psOutput: string): JobRow[] {
  const rows: JobRow[] = [];
  for (const line of psOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s(.*)$/.exec(line);
    if (!match) continue;
    const [pid, ppid, pgid, tpgid] = match.slice(1, 5).map(Number) as [number, number, number, number];
    rows.push({ pid, ppid, pgid, tpgid, tty: match[5]!, isDefunct: match[6]!.startsWith('Z'), comm: match[7]!.trim() });
  }
  return rows;
}

const readJobTable = sharedPsReader('pid=,ppid=,pgid=,tpgid=,tty=,stat=,comm=', parseJobTable);

const childrenOf = (rows: JobRow[], pid: number): JobRow[] => rows.filter((row) => row.ppid === pid && row.pid !== pid && !row.isDefunct);

/** Programs that draw a prompt. They may stay beside an idle shell, and nobody would miss them. */
const PROMPT_HELPER = /^(gitstatusd|starship|oh-my-posh)/;

/**
 * The program that would be lost with the shell `shellPid`: the one in its foreground
 * (`foregroundOf`), else a process that it or one of its children started and that still runs;
 * null when there is none. What a shell starts for its own prompt does not count: a
 * `PROMPT_HELPER`, the shell that started one, and a copy of the shell on a terminal of its own
 * (zsh's `zpty`, in which prompts look at the git status).
 */
export function jobOf(rows: JobRow[], shellPid: number, isPath: (comm: string) => boolean = () => false): string | null {
  const front = foregroundOf(rows, shellPid, isPath);
  if (front !== null) return front;
  const shell = rows.find((row) => row.pid === shellPid);
  if (!shell) return null;
  const nameOf = (row: JobRow): string => programName(row.comm, isPath);
  const isForPrompt = (row: JobRow): boolean => {
    const children = childrenOf(rows, row.pid);
    if (!children.every(isForPrompt)) return false;
    const name = nameOf(row);
    return PROMPT_HELPER.test(name) || (shellKind(name) !== null && children.length > 0) || (name === nameOf(shell) && row.tty !== shell.tty);
  };
  const job = childrenOf(rows, shellPid).find((row) => !isForPrompt(row));
  return job ? nameOf(job) : null;
}

/** `jobOf` of the present process table; undefined when it cannot be read. */
export async function readJob(shellPid: number): Promise<string | null | undefined> {
  const rows = await readJobTable();
  return rows && jobOf(rows, shellPid, existsSync);
}

const SHELL_NAME = /^(sh|bash|dash|ash|zsh|ksh|mksh|fish)$/;

/**
 * The program that the command line of an exec session runs now (`execPlan`): the process `pid`
 * began as `/bin/sh -c <line>` and may have become the program itself; else the first one below it
 * that is no shell, or the innermost shell. Null when only the shell of the line works.
 */
export function execProgramOf(rows: JobRow[], pid: number, isPath: (comm: string) => boolean = () => false): string | null {
  const nameOf = (row: JobRow): string => programName(row.comm, isPath);
  let program = rows.find((row) => row.pid === pid);
  const seen = new Set<number>();
  while (program && SHELL_NAME.test(nameOf(program)) && !seen.has(program.pid)) {
    seen.add(program.pid);
    const [child] = childrenOf(rows, program.pid);
    if (!child) return program.pid === pid ? null : nameOf(program);
    program = child;
  }
  return program ? nameOf(program) : null;
}

/** `execProgramOf` the present process table; undefined when it cannot be read. */
export async function readExecProgram(pid: number): Promise<string | null | undefined> {
  const rows = await readJobTable();
  return rows && execProgramOf(rows, pid, existsSync);
}

// ---------------------------------------------------------------------------------------------
// Windows

/** Git's `bin\bash.exe` only starts the real one, `usr\bin\bash.exe`, and waits for it. */
const isGitBashStarter = (shell: string): boolean => /(^|[\\/])bin[\\/]bash\.exe$/i.test(shell) && !/[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(shell);

/** The programs of WSL run in another system, which no process table here shows. */
export const isWslShell = (shell: string): boolean => /(^|[\\/])wsl(\.exe)?$/i.test(shell) || isWslBash(shell, 'win32');

/**
 * The program that would be lost with the shell `shellPid`, whose file is `shell` (null: not
 * known), from the lines of `mindal-host --programs`: PID, parent's PID, name and start of each
 * program besides the shell. Null when there is none. A copy of the shell gives the name only when nothing
 * else does: PowerShell and Git Bash run their jobs under one.
 */
export function windowsJobOf(output: string, shellPid: number, shell: string | null): string | null {
  const own = shell?.split(/[\\/]/).pop()?.replace(/\.exe$/i, '').toLowerCase();
  let copy: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    const [, ppid, file] = line.split('\t');
    if (!file) continue;
    const name = file.replace(/\.exe$/i, '');
    if (PROMPT_HELPER.test(name) || /^(conhost|openconsole)$/i.test(name)) continue;
    if (shell !== null && isGitBashStarter(shell) && Number(ppid) === shellPid && /^bash$/i.test(name)) continue;
    if (name.toLowerCase() !== own) return name;
    copy ??= name;
  }
  return copy;
}

/** `windowsJobOf` now; undefined when it cannot be told. `program`: a `mindal-host`. */
export function readWindowsJob(program: string, shellPid: number, shell: string | null): Promise<string | null | undefined> {
  if (shell !== null && isWslShell(shell)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(program, ['--programs', String(shellPid)], { encoding: 'utf8', timeout: 5000, windowsHide: true }, (error, stdout) => {
      resolve(error ? undefined : windowsJobOf(stdout, shellPid, shell));
    });
  });
}
