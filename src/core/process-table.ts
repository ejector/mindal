// The process table with full command lines (pid, parent pid, command line of every process), read
// asynchronously on macOS/Linux (`ps`) and Windows (PowerShell's Win32_Process). Host-free: plain
// Node. Reads are cached for a short time and shared, since Windows' PowerShell read takes 0.5–2 s
// and Claude Code's status line fires often. The one `ps … pid=,ppid=,<args|comm>=` command and
// parser: `src/core/hook-guard.ts` builds on `psTableArgs` and `parsePsOutput` too.
import { execFile } from 'node:child_process';

export interface ProcessEntry {
  pid: number;
  ppid: number;
  /** The full command line (empty when the OS does not tell, e.g. a Windows system process). */
  commandLine: string;
}

/** How long a read is reused; default of `createProcessTableReader`. */
export const PROCESS_TABLE_CACHE_MS = 1000;

/**
 * How old (counted from when its read started) a table `readFresh` still takes as fresh; default of
 * `createProcessTableReader`. Lets reports that arrive together share one read.
 */
export const PROCESS_TABLE_FRESH_MS = 200;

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
  /** How old (from its start) a read `readFresh` still takes; default `PROCESS_TABLE_FRESH_MS`. */
  freshMs?: number;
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
  /**
   * A table read after the call (or started at most the fresh time before it): the cached table or
   * the read in flight when started that recently, else a new read. A read in flight that started
   * earlier is not taken: one new read starts when it finishes, shared by every `readFresh` that
   * arrives meanwhile, so concurrent fresh reads never run more than one extra command. Fills the
   * cache like `read`.
   */
  readFresh(): Promise<ProcessEntry[] | null>;
  /**
   * Forgets the cached table: the next `read` reads anew (a read in flight is not reused either).
   * A read still in flight from before goes on: the reads after the clear share one new read that
   * starts when it finishes, so frequent clears never run more than one extra command at a time.
   */
  clear(): void;
}

/** A process table reader with a short cache and one shared read in flight. */
export function createProcessTableReader(options: ProcessTableReaderOptions = {}): ProcessTableReader {
  const platform = options.platform ?? process.platform;
  const cacheMs = options.cacheMs ?? PROCESS_TABLE_CACHE_MS;
  const freshMs = options.freshMs ?? PROCESS_TABLE_FRESH_MS;
  const run = options.run ?? runExecFile;
  const now = options.now ?? Date.now;
  const { file, args } = processTableCommand(platform);
  const timeoutMs = platform === 'win32' ? 10_000 : 2000;
  /** `at`: when its read finished (the cache time counts from it); `startedAt`: when it started. */
  let cached: { table: ProcessEntry[] | null; at: number; startedAt: number } | null = null;
  /** `generation`: the `clear` count when it started (older than `generation`: stale, not reused). */
  let inFlight: { promise: Promise<ProcessEntry[] | null>; startedAt: number; generation: number } | null = null;
  /** The `read` queued behind a stale read in flight, shared by the reads of its generation. */
  let pending: { promise: Promise<ProcessEntry[] | null>; generation: number } | null = null;
  /** The latest read started (kept after it finishes) and its number. */
  let latest: { promise: Promise<ProcessEntry[] | null>; seq: number } | null = null;
  /** The fresh read queued behind a read in flight that started too early for `readFresh`. */
  let queued: Promise<ProcessEntry[] | null> | null = null;
  /** Reads started so far. */
  let reads = 0;
  /** Bumped by `clear`: a read started before it does not fill the cache. */
  let generation = 0;

  const start = (): Promise<ProcessEntry[] | null> => {
    const started = generation;
    const startedAt = now();
    const seq = ++reads;
    const promise: Promise<ProcessEntry[] | null> = run(file, args, timeoutMs).then(
      (output) => parseProcessTableOutput(output, platform),
      () => null,
    ).then((table) => {
      if (inFlight?.promise === promise) inFlight = null;
      if (started === generation) cached = { table, at: now(), startedAt };
      return table;
    });
    inFlight = { promise, startedAt, generation: started };
    latest = { promise, seq };
    return promise;
  };

  return {
    read() {
      if (cached && now() - cached.at < cacheMs) return Promise.resolve(cached.table);
      if (!inFlight) return start();
      if (inFlight.generation === generation) return inFlight.promise;
      // A read from before a `clear`: one new read starts when it finishes, shared by this generation.
      if (pending?.generation === generation) return pending.promise;
      const wanted = generation;
      const promise: Promise<ProcessEntry[] | null> = inFlight.promise.then(() => {
        if (pending?.promise === promise) pending = null;
        // A read started meanwhile (by `readFresh` or for a later generation) is new enough.
        return inFlight !== null && inFlight.generation >= wanted ? inFlight.promise : start();
      });
      pending = { promise, generation: wanted };
      return promise;
    },
    readFresh() {
      const t = now();
      if (cached && t - cached.startedAt <= freshMs) return Promise.resolve(cached.table);
      if (inFlight && inFlight.generation === generation && t - inFlight.startedAt <= freshMs) return inFlight.promise;
      if (!inFlight) return start();
      if (queued) return queued;
      const before = reads;
      const current = queued = inFlight.promise.then(() => {
        if (queued === current) queued = null;
        // A read that started after this request (e.g. after a `clear`) is fresh enough.
        return latest !== null && latest.seq > before ? latest.promise : start();
      });
      return current;
    },
    clear() {
      generation++;
      cached = null;
    },
  };
}
