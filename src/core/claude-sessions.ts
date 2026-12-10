// Claude Code's session files of a folder: `<config>/projects/<encoded cwd>/<uuid>.jsonl`.
// Host-free: plain Node. Reading never throws: a missing or unreadable folder or file gives no rows.
import { createReadStream, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isClaudeCommandLine } from './claude-attach';
import type { ProcessEntry } from './process-table';
import type { ClaudeSessionRow } from './types';

/** At most this many rows are returned (the 200 most recently active sessions). */
export const CLAUDE_SESSION_LIMIT = 200;
export const TITLE_MAX = 60;
/** At most this many files are examined per listing (cache hits and untitled files count). */
export const CLAUDE_FILE_LIMIT = 500;
/** Claude Code cuts longer encoded folder names and adds a hash suffix (an assumed rule, see the plan's Decisions). */
const ENCODED_MAX = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isClaudeSessionId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** The folder Claude Code keeps a project's sessions in (every non-alphanumeric character becomes `-`). */
export async function claudeProjectDir(configDir: string, cwd: string): Promise<string> {
  let real = cwd;
  try {
    real = await fs.realpath(cwd);
  } catch {
    // keep the plain cwd
  }
  const encoded = real.replace(/[^a-zA-Z0-9]/g, '-');
  const projects = join(configDir, 'projects');
  if (encoded.length > ENCODED_MAX) {
    // Long names: the folder keeps the first 200 characters plus a suffix; find it by that prefix.
    const prefix = encoded.slice(0, ENCODED_MAX);
    try {
      const found = (await fs.readdir(projects)).filter((n) => n.startsWith(prefix)).sort();
      if (found[0]) return join(projects, found[0]);
    } catch {
      // no projects folder
    }
  }
  return join(projects, encoded);
}

export interface ParsedClaudeSession {
  title: string | null;
  firstPrompt: string | null;
  /** The last `last-prompt` entry: what `claude --resume` shows for a session without a title. */
  lastPrompt: string | null;
  /** Time of the last entry that carries a `timestamp` (what `claude --resume` sorts by), ms; null if none. */
  activity: number | null;
}

function clean(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(t);
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('')}…` : t;
}

function keep(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return clean(value) || null;
}

function firstText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const blocks = content as ({ type?: unknown; text?: unknown } | null)[];
    if (blocks.some((b) => b?.type === 'tool_result')) return null;
    const block = blocks.find((b) => b?.type === 'text');
    if (block && typeof block.text === 'string') return block.text;
  }
  return null;
}

/**
 * The time of a line's entry: the `timestamp` right after the entry's own `"uuid"` (the last keys
 * of the line). Found from the end, so a multi-MB line is not scanned by a regex.
 */
function entryTime(line: string): number | null {
  const KEY = '"timestamp":"';
  if (!line.includes(KEY)) return null;
  const pair = line.lastIndexOf('","' + KEY.slice(1));
  let at = -1;
  if (pair >= 44 && line.startsWith('"uuid":"', pair - 44) && !line.slice(pair - 36, pair).includes('"')) {
    at = pair + 3 + KEY.length - 1;
  }
  if (at < 0) at = line.indexOf(KEY) + KEY.length;
  const ms = Date.parse(line.slice(at, line.indexOf('"', at)));
  return Number.isNaN(ms) ? null : ms;
}

/** Collects the title, the first and last prompt and the activity time from a session file's lines, one at a time. */
class SessionScanner {
  private custom: string | null = null;
  private agent: string | null = null;
  private ai: string | null = null;
  private firstPrompt: string | null = null;
  private lastPrompt: string | null = null;
  private activity: number | null = null;

  feed(line: string): void {
    // The last entry's timestamp is the session's activity time. Read it without parsing the line.
    // Claude Code writes `message` before the entry's own `uuid` and `timestamp` (the last keys),
    // so a nested payload (a tool input, a tool result) can carry another `timestamp` earlier or
    // later. The entry's own is the one right after a `"uuid":"<36 chars>",`: take the last such
    // pair. Lines without that pair (other entry types) fall back to the first `timestamp`.
    const ms = entryTime(line);
    if (ms !== null) this.activity = ms;
    // Skip lines that cannot matter before parsing (tool results can be megabytes).
    // This relies on Claude Code writing compact JSON (`"type":"user"`, no space after the colon);
    // a spaced line is ignored (pinned by a test).
    const wantsTitle = line.includes('"custom-title"') || line.includes('"agent-name"') || line.includes('"ai-title"') || line.includes('"last-prompt"');
    // Tool results are `"type":"user"` lines too: skip them (they are never the first prompt).
    const wantsPrompt = this.firstPrompt === null && line.includes('"type":"user"') && !line.includes('"tool_result"');
    if (!wantsTitle && !wantsPrompt) return;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) return;
      entry = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    switch (entry.type) {
      case 'custom-title':
        this.custom = keep(entry.customTitle) ?? this.custom;
        break;
      case 'agent-name':
        this.agent = keep(entry.agentName) ?? this.agent;
        break;
      case 'ai-title':
        this.ai = keep(entry.aiTitle) ?? this.ai;
        break;
      case 'last-prompt':
        // Like the first prompt: wrapped text (`<command-name>…`) is no title.
        if (typeof entry.lastPrompt === 'string' && entry.lastPrompt.trimStart().startsWith('<')) break;
        this.lastPrompt = keep(entry.lastPrompt) ?? this.lastPrompt;
        break;
      case 'user': {
        if (this.firstPrompt !== null || entry.isMeta === true || entry.isSidechain === true) break;
        const message = entry.message as { content?: unknown } | undefined;
        const raw = firstText(message?.content);
        if (raw === null || raw.trimStart().startsWith('<')) break;
        this.firstPrompt = keep(raw);
        break;
      }
    }
  }

  result(): ParsedClaudeSession {
    return {
      title: this.custom ?? this.agent ?? this.ai,
      firstPrompt: this.firstPrompt,
      lastPrompt: this.lastPrompt,
      activity: this.activity,
    };
  }
}

/** Title (custom-title, agent-name, ai-title, in that order; last one wins), the last and the first real user message, the activity time. */
export function parseClaudeSession(text: string): ParsedClaudeSession {
  const scanner = new SessionScanner();
  for (const line of text.split('\n')) scanner.feed(line);
  return scanner.result();
}

/** The same, read line by line from a file, so no string of the file's size exists. */
async function parseClaudeSessionFile(path: string): Promise<ParsedClaudeSession> {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const scanner = new SessionScanner();
  try {
    for await (const line of lines) scanner.feed(line);
  } finally {
    lines.close();
    stream.destroy();
  }
  return scanner.result();
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  title: string | null;
  /** The session's activity time: the last timestamp in the file, else the file's mtime. */
  time: number;
}
/** Per project folder: file path -> entry. A failed read is cached as no title, so it is not retried. */
const cache = new Map<string, Map<string, CacheEntry>>();
const inFlight = new Map<string, Promise<ClaudeSessionRow[]>>();

/** The recent sessions in `dir`, newest first; only those with a title or a first message. */
export function listClaudeSessions(dir: string): Promise<ClaudeSessionRow[]> {
  const pending = inFlight.get(dir);
  if (pending) return pending;
  const run = listUncached(dir).finally(() => inFlight.delete(dir));
  inFlight.set(dir, run);
  return run;
}

async function listUncached(dir: string): Promise<ClaudeSessionRow[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const files: { id: string; path: string; mtimeMs: number; size: number }[] = [];
  await Promise.all(
    names.map(async (name) => {
      if (!name.endsWith('.jsonl')) return;
      const id = name.slice(0, -'.jsonl'.length);
      if (!UUID.test(id)) return;
      const path = join(dir, name);
      try {
        const st = await fs.stat(path);
        if (st.isFile()) files.push({ id, path, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // gone meanwhile
      }
    }),
  );
  const old = cache.get(dir);
  const fresh = new Map<string, CacheEntry>();
  // Only files still present stay cached; the folder's map is replaced after the listing.
  for (const f of files) {
    const e = old?.get(f.path);
    if (e) fresh.set(f.path, e);
  }
  cache.set(dir, fresh);
  // Files are read newest-mtime first. A session's activity time is never after its file's mtime, so
  // once LIMIT rows are found, a file with an mtime at or before the LIMITth row's time cannot enter.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  // Kept sorted by time, newest first, and capped at the limit: the last row is the worst.
  const rows: ClaudeSessionRow[] = [];
  let examined = 0;
  for (const file of files) {
    // Reading stops at CLAUDE_FILE_LIMIT files, or when no later file can beat the LIMIT rows found.
    if (examined >= CLAUDE_FILE_LIMIT) break;
    const worst = rows.length >= CLAUDE_SESSION_LIMIT ? rows[rows.length - 1] : undefined;
    if (worst && file.mtimeMs <= worst.mtime) break;
    examined++;
    if (file.size === 0) continue;
    let entry = fresh.get(file.path);
    if (!entry || entry.mtimeMs !== file.mtimeMs || entry.size !== file.size) {
      try {
        const parsed = await parseClaudeSessionFile(file.path);
        entry = {
          mtimeMs: file.mtimeMs,
          size: file.size,
          title: parsed.title ?? parsed.lastPrompt ?? parsed.firstPrompt,
          time: Math.min(parsed.activity ?? file.mtimeMs, file.mtimeMs),
        };
      } catch {
        entry = { mtimeMs: file.mtimeMs, size: file.size, title: null, time: file.mtimeMs };
      }
      fresh.set(file.path, entry);
    }
    if (!entry.title) continue;
    // Binary search for the first row older than this one (equal times keep the reading order).
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((rows[mid]?.mtime ?? 0) >= entry.time) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= CLAUDE_SESSION_LIMIT) continue;
    rows.splice(lo, 0, { id: file.id, title: entry.title, mtime: entry.time });
    if (rows.length > CLAUDE_SESSION_LIMIT) rows.pop();
  }
  return rows;
}

/** Test hook: forget the cached titles. */
export function clearClaudeSessionCache(): void {
  cache.clear();
}

/** Test hook: how many titles are cached. */
export function claudeSessionCacheSize(): number {
  let n = 0;
  for (const m of cache.values()) n += m.size;
  return n;
}

/** A Claude Code session that runs under Claude's background supervisor (`<config>/sessions/<pid>.json`, `kind: "bg"`). */
export interface BackgroundClaudeJob {
  /** The background session's process. */
  pid: number;
  /** The Claude session UUID, lower case. */
  sessionId: string;
  /** What `claude attach` takes (the first 8 hex digits of the UUID). */
  jobId: string;
}

/** A job id that is safe to type into a shell (not an option: no leading `-`). */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Whether `value` is a valid background job id (`backgroundClaudeJobs` and `bar report`/hooks share this rule). */
export function isClaudeJobId(value: unknown): value is string {
  return typeof value === 'string' && JOB_ID.test(value);
}
/** More session files than this are not read (each is a few hundred bytes): the newest by mtime are. */
const SESSION_FILE_LIMIT = 500;

/** Whether a process runs (a process of another user counts: `EPERM`). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether a pid is a running Claude Code process, by the process table: the pid is in it and its
 * command line runs Claude Code (a stale session file whose pid was reused by another program does
 * not count). Without a table (it could not be read), whether the process runs at all.
 */
export function claudeProcessCheck(table: readonly ProcessEntry[] | null, alive: (pid: number) => boolean = processAlive): (pid: number) => boolean {
  if (table === null) return alive;
  const claudePids = new Set(table.filter((row) => isClaudeCommandLine(row.commandLine)).map((row) => row.pid));
  return (pid) => claudePids.has(pid);
}

/**
 * The background Claude sessions that run now: entries of `<config>/sessions/*.json` with
 * `kind: "bg"`, a live `pid` (`alive`; the core passes `claudeProcessCheck`, which also checks the
 * process is Claude Code), a UUID `sessionId` and a `jobId`. Read-only; a missing folder or a bad
 * file gives no rows, never an error.
 */
export async function backgroundClaudeJobs(configDir: string, alive: (pid: number) => boolean = processAlive): Promise<BackgroundClaudeJob[]> {
  const dir = join(configDir, 'sessions');
  let names: string[];
  try {
    names = (await fs.readdir(dir)).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  if (names.length > SESSION_FILE_LIMIT) {
    // A running session's file is among the newest; a file that cannot be stat'ed goes last.
    const stamped = await Promise.all(
      names.map(async (name) => ({ name, mtimeMs: await fs.stat(join(dir, name)).then((st) => st.mtimeMs, () => -Infinity) })),
    );
    names = stamped
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, SESSION_FILE_LIMIT)
      .map((file) => file.name);
  }
  const jobs = await Promise.all(
    names.map(async (name): Promise<BackgroundClaudeJob | null> => {
      let entry: unknown;
      try {
        entry = JSON.parse(await fs.readFile(join(dir, name), 'utf8'));
      } catch {
        return null;
      }
      if (typeof entry !== 'object' || entry === null) return null;
      const { kind, pid, sessionId, jobId } = entry as Record<string, unknown>;
      if (kind !== 'bg' || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
      if (!isClaudeSessionId(sessionId) || !isClaudeJobId(jobId)) return null;
      if (!alive(pid)) return null;
      return { pid, sessionId: sessionId.toLowerCase(), jobId };
    }),
  );
  return jobs.filter((job): job is BackgroundClaudeJob => job !== null).sort((a, b) => a.pid - b.pid);
}
