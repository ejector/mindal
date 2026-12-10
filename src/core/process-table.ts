// The process table with full command lines (pid, parent pid, command line of every process), read
// asynchronously on macOS/Linux (`ps`) and Windows (PowerShell's Win32_Process). Host-free: plain
// Node. Reads are cached for a short time and shared, since Windows' PowerShell read takes 0.5–2 s
// and Claude Code's status line fires often. The one `ps … pid=,ppid=,<args|comm>=` command and
// parser: `src/cli/hook-guard.ts` builds on `psTableArgs` and `parsePsOutput` too.
import { execFile } from 'node:child_process';

export interface ProcessEntry {
  pid: number;
  ppid: number;
  /** The full command line (empty when the OS does not tell, e.g. a Windows system process). */
  commandLine: string;
}

/** How long a read is reused; default of `createProcessTableReader`. */
export const PROCESS_TABLE_CACHE_MS = 1000;

/** The PowerShell script that prints `pid<TAB>ppid<TAB>command line` per process, as UTF-8. */
export const WINDOWS_PROCESS_SCRIPT =
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
  'Get-CimInstance Win32_Process | ForEach-Object { ' +
  '"$($_.ProcessId)`t$($_.ParentProcessId)`t$(($_.CommandLine -replace \'[\\r\\n]+\', \' \'))" }';

/** The `ps` arguments that print `pid ppid <column>` for every process; -ww: never cut the column to a width. */
export function psTableArgs(column: 'args' | 'comm' = 'args'): string[] {
  return ['-A', '-ww', '-o', `pid=,ppid=,${column}=`];
}

/** The program and arguments that print the process table on `platform`. */
export function processTableCommand(platform: NodeJS.Platform): { file: string; args: string[] } {
  if (platform === 'win32') {
    return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SCRIPT] };
  }
  return { file: 'ps', args: psTableArgs('args') };
}

/** Parses `ps -A -ww -o pid=,ppid=,args=` output (macOS and Linux; also with the `comm` column). */
export function parsePsOutput(output: string): ProcessEntry[] {
  const rows: ProcessEntry[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line.replace(/\r$/, ''));
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), commandLine: (match[3] ?? '').trim() });
  }
  return rows;
}

/** Parses the `pid<TAB>ppid<TAB>command line` lines of `WINDOWS_PROCESS_SCRIPT` (CRLF or LF). */
export function parseWindowsOutput(output: string): ProcessEntry[] {
  const rows: ProcessEntry[] = [];
  for (const raw of output.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const first = line.indexOf('\t');
    if (first < 0) continue;
    const second = line.indexOf('\t', first + 1);
    const pidText = line.slice(0, first).trim();
    const ppidText = (second < 0 ? line.slice(first + 1) : line.slice(first + 1, second)).trim();
    if (!/^\d+$/.test(pidText) || !/^\d+$/.test(ppidText)) continue;
    rows.push({ pid: Number(pidText), ppid: Number(ppidText), commandLine: second < 0 ? '' : line.slice(second + 1).trim() });
  }
  return rows;
}

/** Parses the output of `processTableCommand(platform)`. */
export function parseProcessTableOutput(output: string, platform: NodeJS.Platform): ProcessEntry[] {
  return platform === 'win32' ? parseWindowsOutput(output) : parsePsOutput(output);
}

/** Runs a program and gives its stdout; rejects when it fails. */
export type RunCommand = (file: string, args: string[], timeoutMs: number) => Promise<string>;

const runExecFile: RunCommand = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

export interface ProcessTableReaderOptions {
  platform?: NodeJS.Platform;
  /** How long a read (or a failed one) is reused, counted from when it finished; default `PROCESS_TABLE_CACHE_MS`. */
  cacheMs?: number;
  /** The command runner (tests); default `execFile`. */
  run?: RunCommand;
  /** The clock in ms (tests); default `Date.now`. */
  now?: () => number;
}

export interface ProcessTableReader {
  /**
   * The process table: a cached one younger than the cache time (counted from when its read
   * finished, so a slow PowerShell read is not stale on arrival), the read in flight, or a new read.
   * Null when the table cannot be read; a failure is cached for the cache time too, so a failing
   * or hanging `ps`/PowerShell is not restarted by every call.
   */
  read(): Promise<ProcessEntry[] | null>;
  /** Forgets the cached table: the next `read` reads anew (a read in flight is not reused either). */
  clear(): void;
}

/** A process table reader with a short cache and one shared read in flight. */
export function createProcessTableReader(options: ProcessTableReaderOptions = {}): ProcessTableReader {
  const platform = options.platform ?? process.platform;
  const cacheMs = options.cacheMs ?? PROCESS_TABLE_CACHE_MS;
  const run = options.run ?? runExecFile;
  const now = options.now ?? Date.now;
  const { file, args } = processTableCommand(platform);
  const timeoutMs = platform === 'win32' ? 10_000 : 2000;
  let cached: { table: ProcessEntry[] | null; at: number } | null = null;
  let inFlight: Promise<ProcessEntry[] | null> | null = null;
  /** Bumped by `clear`: a read started before it does not fill the cache. */
  let generation = 0;

  return {
    read() {
      if (cached && now() - cached.at < cacheMs) return Promise.resolve(cached.table);
      if (inFlight) return inFlight;
      const started = generation;
      const current: Promise<ProcessEntry[] | null> = run(file, args, timeoutMs).then(
        (output) => parseProcessTableOutput(output, platform),
        () => null,
      ).then((table) => {
        if (inFlight === current) inFlight = null;
        if (started === generation) cached = { table, at: now() };
        return table;
      });
      inFlight = current;
      return current;
    },
    clear() {
      generation++;
      cached = null;
      inFlight = null;
    },
  };
}
