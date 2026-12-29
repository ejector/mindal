// The search in Claude Code's conversations: what the user and Claude said in the session files of
// every project (`<config>/projects/<folder>/<uuid>.jsonl`). Host-free: plain Node. The files are
// only read, on the caller's thread in short slices; their text is kept in memory while the search
// is in use, and never logged or put into an error.
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { isClaudeSessionId } from './claude-id';
import { matchConversation, parseSearch } from './claude-search-query';
import {
  SessionScanner,
  clean,
  isClaudeProjectName,
  readSessionFile,
  sessionTime,
  sessionTitle,
  type FileInfo,
  type LineScanner,
  type ScanState,
  type SessionFileRead,
} from './claude-sessions';
import type { ClaudeSearchRow, ClaudeSearchUpdate } from './types';

/** At most this many rows are given; `found` counts the rest too. */
export const CLAUDE_SEARCH_LIMIT = 200;
/** Between two updates of a search, and at the latest before its first one. */
const UPDATE_MS = 100;
/** Matching gives the event loop a turn after this long. */
const SLICE_MS = 8;
/** The conversations' text is dropped this long after its last use. */
const RELEASE_MS = 5 * 60_000;

/** A text of a conversation and who said it. */
export interface Said {
  who: 'user' | 'claude';
  text: string;
}

/** The content of the first `<tag>` in `text`; null when there is none. */
function inner(text: string, tag: string): string | null {
  const start = text.indexOf(`<${tag}>`);
  if (start < 0) return null;
  const from = start + tag.length + 2;
  const end = text.lastIndexOf(`</${tag}>`);
  return text.slice(from, end < from ? undefined : end);
}

/** What the user typed in a text of theirs, out of the tags Claude Code wraps some of it in; '' for one they did not type. */
function typed(text: string): string {
  const own = text.replace(/<\/?pasted_content\b[^>]*>/g, '');
  const tag = /^\s*<([a-z][a-z-]*)/.exec(own)?.[1] ?? '';
  if (tag === 'command-name' || tag === 'command-message') {
    return `${inner(own, 'command-name') ?? inner(own, 'command-message') ?? ''} ${inner(own, 'command-args') ?? ''}`.trim();
  }
  if (tag === 'bash-input') return inner(own, tag) ?? '';
  if (/^(local-command-.*|bash-stdout|bash-stderr|task-notification|system-reminder)$/.test(tag)) return '';
  // Written by Claude Code when the user stops Claude.
  if (/^\s*\[Request interrupted by user( for tool use)?\]\s*$/.test(own)) return '';
  return own;
}

/** The texts of a message's content (a string or blocks); none for a tool's result. */
function textsOf(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const blocks = content as ({ type?: unknown; text?: unknown } | null)[];
  if (blocks.some((block) => block?.type === 'tool_result')) return [];
  return blocks.flatMap((block) => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []));
}

/**
 * What the user or Claude said in an entry of a session file; null for everything else: tool calls
 * and results, thinking, and texts nobody in the conversation wrote (meta entries, notifications,
 * other agents' messages, command output, compaction summaries, errors).
 */
export function saidIn(entry: unknown): Said | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const { type, isMeta, isSidechain, isCompactSummary, isApiErrorMessage, origin, message, attachment } = entry as Record<string, unknown>;
  if (isMeta === true || isSidechain === true) return null;
  const said = (who: Said['who'], texts: string[]): Said | null => {
    const text = texts.filter((part) => part.trim() !== '').join('\n');
    return text === '' ? null : { who, text };
  };
  const byHuman = (from: unknown): boolean => from === undefined || from === null || (from as { kind?: unknown }).kind === 'human';
  switch (type) {
    case 'user':
      if (isCompactSummary === true || !byHuman(origin)) return null;
      return said('user', textsOf((message as { content?: unknown } | undefined)?.content).map(typed));
    case 'attachment': {
      const queued = (attachment ?? {}) as Record<string, unknown>;
      if (queued.type !== 'queued_command' || queued.commandMode !== 'prompt' || queued.isMeta === true || !byHuman(queued.origin)) return null;
      return said('user', textsOf(queued.prompt).map(typed));
    }
    case 'assistant': {
      const { content, model } = (message ?? {}) as { content?: unknown; model?: unknown };
      // `<synthetic>`: Claude Code wrote the message itself.
      if (isApiErrorMessage === true || model === '<synthetic>') return null;
      return said('claude', textsOf(content));
    }
    default:
      return null;
  }
}

/** What a `ConversationScanner` has collected so far. */
export interface ConversationState {
  session: ScanState;
  messages: readonly Said[];
  cwd: string | null;
}

const CWD_KEY = '"cwd":"';

/** Collects what was said in a conversation, its title, activity time and folder from its file's lines, one at a time. */
export class ConversationScanner implements LineScanner<ConversationState> {
  /** What was said, oldest first, in NFC (as the search's terms are). */
  readonly messages: Said[];
  /** The last folder of an entry that the project folder is named after; before there is one, the first folder; null without any. */
  cwd: string | null;
  /** The last folder looked at, as it is in the line. */
  private rawCwd: string | null = null;
  private readonly session: SessionScanner;

  /** `project`: the name of the folder that holds the file. The scanner goes on from `state`, if given. */
  constructor(
    private readonly project: string,
    state?: ConversationState,
  ) {
    this.session = new SessionScanner(state?.session);
    this.messages = [...(state?.messages ?? [])];
    this.cwd = state?.cwd ?? null;
  }

  snapshot(): ConversationState {
    return { session: this.session.snapshot(), messages: [...this.messages], cwd: this.cwd };
  }

  feed(line: string): void {
    this.session.feed(line);
    this.readCwd(line);
    // As in `SessionScanner.feed`, lines that cannot matter are not parsed (compact JSON).
    const wanted =
      (line.includes('"type":"user"') && !line.includes('"tool_result"')) ||
      (line.includes('"type":"assistant"') && line.includes('"type":"text"')) ||
      line.includes('"queued_command"');
    if (!wanted) return;
    let said: Said | null;
    try {
      said = saidIn(JSON.parse(line));
    } catch {
      return; // a broken or half-written line
    }
    if (said) this.messages.push({ who: said.who, text: said.text.normalize('NFC') });
  }

  /** The entry's `cwd`, one of the last keys of its line. */
  private readCwd(line: string): void {
    if (!line.includes(CWD_KEY)) return;
    const from = line.lastIndexOf(CWD_KEY) + CWD_KEY.length;
    if (this.rawCwd !== null && line.startsWith(this.rawCwd, from) && line[from + this.rawCwd.length] === '"') return;
    const raw = /^(?:[^"\\]|\\.)*(?=")/.exec(line.slice(from, from + 10_000))?.[0];
    if (!raw) return;
    let cwd: string;
    try {
      // Parsing also makes a string of its own: a slice would keep the whole line in memory.
      cwd = JSON.parse(`"${raw}"`) as string;
      this.rawCwd = JSON.stringify(cwd).slice(1, -1);
    } catch {
      return;
    }
    if (this.cwd === null || isClaudeProjectName(this.project, cwd)) this.cwd = cwd;
  }

  /** The conversation's title; null when nothing gives one. */
  title(): string | null {
    const first = this.messages[0];
    return sessionTitle(this.session.result()) ?? (first ? clean(first.text) : null);
  }

  /** The conversation's activity time. */
  time(file: FileInfo): number {
    return sessionTime(this.session.result(), file);
  }
}

/** A conversation as it is kept in memory. */
interface Conversation extends SessionFileRead<ConversationState> {
  title: string;
  time: number;
  cwd: string | null;
  messages: readonly Said[];
}

/** A conversation's file, and the name of the folder that holds it. */
interface ConversationFile extends FileInfo {
  project: string;
}

/** A found conversation, before its folder is looked at. */
interface Hit extends Omit<ClaudeSearchRow, 'folder' | 'deleted'> {
  together: boolean;
  cwd: string | null;
}

/** Conversations with all the words in one message first, then the newest; equal ones by id. */
function compareHits(a: Hit, b: Hit): number {
  return Number(b.together) - Number(a.together) || b.mtime - a.mtime || (a.id < b.id ? -1 : 1);
}

export interface ClaudeSearchOptions {
  /** The home folder, shown as `~`; default `os.homedir()`. */
  home?: string;
  /** How long after its last use the text is dropped; default 5 minutes. */
  releaseMs?: number;
}

export class ClaudeSearch {
  /** The conversations read so far, by path. */
  private kept = new Map<string, Conversation>();
  /** The reads under way, by path. */
  private reads = new Map<string, Promise<Conversation | null>>();
  /** Searches and `folderOf` calls under way. */
  private users = 0;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  /** `configDir`: Claude Code's config folder. */
  constructor(
    private readonly configDir: () => Promise<string>,
    private readonly options: ClaudeSearchOptions = {},
  ) {}

  /**
   * Searches the conversations of every project, the most recently written first. `onUpdate` (which
   * must not throw) gets the rows found so far: at once when the first is found, 100 ms after the
   * start at the latest, then at most every 100 ms, and at the end. Once `signal` is aborted it is
   * called no more, and the search ends after the file it is reading (whose text is kept for the
   * next one). Unreadable files are skipped.
   */
  search(query: string, onUpdate: (update: ClaudeSearchUpdate) => void, signal: AbortSignal): Promise<void> {
    return this.using(async () => {
      let ended = false;
      const stopped = (): boolean => ended || signal.aborted || this.disposed;
      const terms = parseSearch(query);
      const hits: Hit[] = [];
      let found = 0;
      let read = 0;
      let total = 0;

      const toRow = this.rowMaker();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let sending: Promise<void> | null = null;
      const send = (done: boolean): Promise<void> => {
        clearTimeout(timer);
        const update = { found, read, total, done };
        sending = Promise.all(hits.map(toRow)).then((rows) => {
          sending = null;
          if (stopped()) return;
          onUpdate({ rows, ...update });
          if (!done) timer = setTimeout(() => void send(false), UPDATE_MS);
        });
        return sending;
      };

      timer = setTimeout(() => void send(false), UPDATE_MS);
      try {
        const files = await this.files();
        if (stopped()) return;
        total = files.length;
        let sliceStart = performance.now();
        for (const file of terms.length > 0 ? files : []) {
          const kept = this.current(file);
          const conversation = kept ?? (await this.read(file));
          if (!kept) sliceStart = performance.now(); // reading gave the event loop its turns
          else if (performance.now() - sliceStart > SLICE_MS) {
            await new Promise((resolve) => setImmediate(resolve));
            sliceStart = performance.now();
          }
          if (stopped()) return;
          read++;
          const match = conversation && matchConversation(conversation.messages, terms);
          if (!match) continue;
          found++;
          const { title, time, cwd } = conversation;
          const { text, marks } = match.snippet;
          const hit: Hit = { id: file.id, title, mtime: time, cwd, who: match.message.who, snippet: text, marks, together: match.together };
          const at = hits.findIndex((other) => compareHits(hit, other) < 0);
          hits.splice(at < 0 ? hits.length : at, 0, hit);
          if (hits.length > CLAUDE_SEARCH_LIMIT) hits.pop();
          if (found === 1 && !sending) void send(false);
        }
        read = total;
        // An update under way goes first: the last one is the last.
        await sending;
        if (!stopped()) await send(true);
      } finally {
        ended = true;
        clearTimeout(timer);
      }
    });
  }

  /** The folder a conversation belongs to (`cwd` null when its file does not say); null when there is no such conversation. */
  folderOf(id: string): Promise<{ cwd: string | null } | null> {
    return this.using(async () => {
      if (!isClaudeSessionId(id)) return null;
      const file = (await this.files(id))[0];
      if (!file) return null;
      const conversation = this.current(file) ?? (await this.read(file));
      return { cwd: conversation?.cwd ?? null };
    });
  }

  /** Ends the searches under way and drops the text. */
  dispose(): void {
    this.disposed = true;
    this.release();
  }

  private release(): void {
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.releaseTimer = null;
    // New maps: a read under way ends in the old ones.
    this.kept = new Map();
    this.reads = new Map();
  }

  /** Runs `task`; the text is released some time after the last one. */
  private async using<T>(task: () => Promise<T>): Promise<T> {
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.releaseTimer = null;
    this.users++;
    try {
      return await task();
    } finally {
      this.users--;
      if (this.users === 0 && !this.disposed) {
        this.releaseTimer = setTimeout(() => this.release(), this.options.releaseMs ?? RELEASE_MS);
        this.releaseTimer.unref();
      }
    }
  }

  /**
   * The conversations' files, or only those of conversation `only`: the last written first, one per
   * conversation. Listing them all drops the text of the files that are gone.
   */
  private async files(only?: string): Promise<ConversationFile[]> {
    const projects = join(await this.configDir(), 'projects');
    const files: ConversationFile[] = [];
    const namesIn = (dir: string): Promise<string[]> => fs.readdir(dir).catch(() => []);
    await Promise.all(
      (await namesIn(projects)).map(async (project) => {
        const dir = join(projects, project);
        const names = only === undefined ? await namesIn(dir) : [`${only}.jsonl`];
        await Promise.all(
          names.map(async (name) => {
            const id = name.slice(0, -'.jsonl'.length);
            if (!name.endsWith('.jsonl') || !isClaudeSessionId(id)) return;
            const path = join(dir, name);
            const st = await fs.stat(path).catch(() => null);
            if (st?.isFile() && st.size > 0) files.push({ id, path, project, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino });
          }),
        );
      }),
    );
    if (only === undefined) {
      const paths = new Set(files.map((file) => file.path));
      for (const path of this.kept.keys()) if (!paths.has(path)) this.kept.delete(path);
    }
    const ids = new Set<string>();
    return files
      .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1))
      .filter(({ id }) => !ids.has(id.toLowerCase()) && ids.add(id.toLowerCase()));
  }

  /** A file's conversation from memory, unless the file has changed since it was read. */
  private current(file: ConversationFile): Conversation | null {
    const kept = this.kept.get(file.path);
    return kept && kept.mtimeMs === file.mtimeMs && kept.size === file.size ? kept : null;
  }

  /** Reads a file's conversation, only what was added to it when it has just grown; null when it cannot be read. */
  private async read(file: ConversationFile): Promise<Conversation | null> {
    // A read under way is shared, unless the file has grown since it began.
    for (let pending = this.reads.get(file.path); pending; pending = this.reads.get(file.path)) {
      const conversation = await pending;
      if (!conversation || conversation.size >= file.size) return conversation;
    }
    const { kept, reads } = this;
    const run = readSessionFile(file, kept.get(file.path), (state?: ConversationState) => new ConversationScanner(file.project, state)).then(
      ({ read, scanner }): Conversation => {
        const conversation = { ...read, title: scanner.title() ?? '', time: scanner.time(file), cwd: scanner.cwd, messages: scanner.messages };
        kept.set(file.path, conversation);
        return conversation;
      },
      () => null,
    );
    reads.set(file.path, run);
    return run.finally(() => reads.delete(file.path));
  }

  /** Makes the rows of one search: whether a folder exists is looked up once per folder. */
  private rowMaker(): (hit: Hit) => Promise<ClaudeSearchRow> {
    const home = this.options.home ?? homedir();
    // Claude Code writes real paths.
    const homes = fs.realpath(home).then((real) => [real, home], () => [home]);
    const missing = new Map<string, Promise<boolean>>();
    return async ({ cwd, together: _, ...hit }) => {
      if (cwd === null) return { ...hit, folder: null, deleted: false };
      let deleted = missing.get(cwd);
      if (!deleted) {
        deleted = fs.stat(cwd).then(
          (st) => !st.isDirectory(),
          (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR',
        );
        missing.set(cwd, deleted);
      }
      const inHome = (await homes).find((dir) => cwd === dir || cwd.startsWith(dir + sep));
      return { ...hit, folder: inHome === undefined ? cwd : `~${cwd.slice(inHome.length)}`, deleted: await deleted };
    };
  }
}
