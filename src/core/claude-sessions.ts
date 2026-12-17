// Claude Code's session files of a folder: `<config>/projects/<encoded cwd>/<uuid>.jsonl`.
// Host-free: plain Node. Reading never throws: a missing or unreadable folder or file gives no rows.
// Results are cached per file; a file that has only grown since it was last read is read from where
// that read stopped (Claude Code appends to the file of a running session), not from the start.
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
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

/** What a `SessionScanner` has collected so far: enough to go on with the lines after them. */
interface ScanState {
  custom: string | null;
  agent: string | null;
  ai: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
  activity: number | null;
}

/** Collects the title, the first and last prompt and the activity time from a session file's lines, one at a time. */
class SessionScanner {
  private custom: string | null = null;
  private agent: string | null = null;
  private ai: string | null = null;
  private firstPrompt: string | null = null;
  private lastPrompt: string | null = null;
  private activity: number | null = null;

  /** A scanner that goes on from `state` (a fresh one without it). */
  constructor(state?: ScanState) {
    if (state) {
      this.custom = state.custom;
      this.agent = state.agent;
      this.ai = state.ai;
      this.firstPrompt = state.firstPrompt;
      this.lastPrompt = state.lastPrompt;
      this.activity = state.activity;
    }
  }

  snapshot(): ScanState {
    return { custom: this.custom, agent: this.agent, ai: this.ai, firstPrompt: this.firstPrompt, lastPrompt: this.lastPrompt, activity: this.activity };
  }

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

/** Bytes per read of a session file. */
export const CLAUDE_READ_CHUNK = 64 * 1024;
/** How many bytes before a stored offset must be unchanged for a grown file to be read from there. */
const TAIL_BYTES = 64;
const NEWLINE = 0x0a;
/** Test hook's counter: bytes read from session files. */
let bytesRead = 0;

async function readAt(handle: fs.FileHandle, buffer: Buffer, position: number): Promise<number> {
  const { bytesRead: n } = await handle.read(buffer, 0, buffer.length, position);
  bytesRead += n;
  return n;
}

/** One line's bytes as text, like `readline` gives it: UTF-8, a trailing `\r` dropped. */
function lineText(bytes: Buffer): string {
  const end = bytes.length > 0 && bytes[bytes.length - 1] === 0x0d ? bytes.length - 1 : bytes.length;
  return bytes.toString('utf8', 0, end);
}

const NEWLINE_BYTES = Buffer.from([NEWLINE]);

/**
 * The last up to TAIL_BYTES bytes of `parts` joined, copied into a buffer of its own: a slice of
 * Node's shared buffer pool would keep the whole pool slab alive in the cache.
 */
function lastBytes(parts: Buffer[], total: number): Buffer {
  const out = Buffer.alloc(Math.min(total, TAIL_BYTES));
  let at = out.length;
  for (let i = parts.length - 1; i >= 0 && at > 0; i--) {
    const part = parts[i] as Buffer;
    const take = Math.min(part.length, at);
    part.copy(out, at - take, part.length - take);
    at -= take;
  }
  return out;
}

/**
 * Feeds the complete lines of `[start, end)` to `onLine`, read as raw bytes and split at `\n`, so a
 * chunk boundary never cuts a character. Gives the offset after the last `\n` (`start` if none),
 * the last up to TAIL_BYTES bytes before that offset (`tail` if no line ended) and the bytes after
 * it (a line still being written), which are not fed.
 */
async function readLines(
  handle: fs.FileHandle,
  start: number,
  end: number,
  tail: Buffer,
  onLine: (line: string) => void,
): Promise<{ offset: number; tail: Buffer; rest: Buffer }> {
  let position = start;
  let offset = start;
  let pending: Buffer[] = [];
  // The bytes before the read offset that the tail is made of: `tail`, then each line and its
  // `\n`, the oldest dropped while the rest still hold TAIL_BYTES. The tail is built once, at the
  // end.
  const recent: Buffer[] = [tail];
  let recentBytes = tail.length;
  let lineEnded = false;
  while (position < end) {
    const chunk = Buffer.allocUnsafe(Math.min(CLAUDE_READ_CHUNK, end - position));
    const n = await readAt(handle, chunk, position);
    if (n === 0) break; // the file shrank meanwhile
    let from = 0;
    for (let nl = chunk.indexOf(NEWLINE, 0); nl >= 0 && nl < n; nl = chunk.indexOf(NEWLINE, from)) {
      const piece = chunk.subarray(from, nl);
      const line = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece;
      onLine(lineText(line));
      recent.push(line, NEWLINE_BYTES);
      recentBytes += line.length + 1;
      for (let first = recent[0]; first && recentBytes - first.length >= TAIL_BYTES; first = recent[0]) {
        recent.shift();
        recentBytes -= first.length;
      }
      lineEnded = true;
      pending = [];
      from = nl + 1;
      offset = position + from;
    }
    if (from < n) pending.push(chunk.subarray(from, n));
    position += n;
  }
  return { offset, tail: lineEnded ? lastBytes(recent, recentBytes) : tail, rest: Buffer.concat(pending) };
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  title: string | null;
  /** The session's activity time: the last timestamp in the file, else the file's mtime. */
  time: number;
  /**
   * Bytes of complete lines read: up to and including the last `\n`. A grown file is read from
   * here, where the last read stopped; a half-written last line after it is read again then.
   */
  offset: number;
  /** The last up to TAIL_BYTES bytes before `offset`: a grown file is read from `offset` only while they are unchanged. */
  tail: Buffer;
  /** The scanner's state after the lines before `offset`; none after a failed read (the file is read in full once it changes). */
  scan: ScanState | null;
}
/** Per project folder: file path -> entry. A failed read is cached as no title, so it is not retried. */
const cache = new Map<string, Map<string, CacheEntry>>();
const inFlight = new Map<string, Promise<ClaudeSessionRow[]>>();

interface FileInfo {
  id: string;
  path: string;
  mtimeMs: number;
  size: number;
  ino: number;
}

/**
 * A file's cache entry. A file that only grew since `old` was made (same inode, larger, the bytes
 * before the old offset unchanged) is read from that offset on, with the scanner restored from
 * there; any other file is read in full. Either way the result equals a full read's.
 */
async function readEntry(file: FileInfo, old: CacheEntry | undefined): Promise<CacheEntry> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file.path, 'r');
    let start = 0;
    let before: Buffer = Buffer.alloc(0);
    let state: ScanState | undefined;
    // `old.offset` is never past `old.size`: a read stops at the size it was given.
    if (old?.scan && old.ino === file.ino && file.size > old.size) {
      let same = true;
      if (old.tail.length > 0) {
        const check = Buffer.alloc(old.tail.length);
        const n = await readAt(handle, check, old.offset - old.tail.length);
        same = n === check.length && check.equals(old.tail);
      }
      if (same) {
        start = old.offset;
        before = old.tail;
        state = old.scan;
      }
    }
    const scanner = new SessionScanner(state);
    const { offset, tail, rest } = await readLines(handle, start, file.size, before, (line) => scanner.feed(line));
    const scan = scanner.snapshot();
    // The half-written last line counts, as readline would give it, but is not stored.
    if (rest.length > 0) scanner.feed(lineText(rest));
    const parsed = scanner.result();
    return {
      mtimeMs: file.mtimeMs,
      size: file.size,
      ino: file.ino,
      title: parsed.title ?? parsed.lastPrompt ?? parsed.firstPrompt,
      time: Math.min(parsed.activity ?? file.mtimeMs, file.mtimeMs),
      offset,
      tail,
      scan,
    };
  } catch {
    return { mtimeMs: file.mtimeMs, size: file.size, ino: file.ino, title: null, time: file.mtimeMs, offset: 0, tail: Buffer.alloc(0), scan: null };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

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
  const files: FileInfo[] = [];
  await Promise.all(
    names.map(async (name) => {
      if (!name.endsWith('.jsonl')) return;
      const id = name.slice(0, -'.jsonl'.length);
      if (!UUID.test(id)) return;
      const path = join(dir, name);
      try {
        const st = await fs.stat(path);
        if (st.isFile()) files.push({ id, path, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino });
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
      entry = await readEntry(file, entry);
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

/** Test hook: the bytes read from session files since the last reset. */
export function claudeSessionBytesRead(): number {
  return bytesRead;
}

/** Test hook: start counting the bytes read from zero. */
export function resetClaudeSessionBytesRead(): void {
  bytesRead = 0;
}

/** Test hook: how many titles are cached. */
export function claudeSessionCacheSize(): number {
  let n = 0;
  for (const m of cache.values()) n += m.size;
  return n;
}
