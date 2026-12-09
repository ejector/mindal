// Claude Code's session files of a folder: `<config>/projects/<encoded cwd>/<uuid>.jsonl`.
// Host-free: plain Node. Reading never throws: a missing or unreadable folder or file gives no rows.
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { ClaudeSessionRow } from './types';

export const CLAUDE_SESSION_LIMIT = 30;
export const TITLE_MAX = 60;
/** At most this many files are examined per listing (cache hits and untitled files count). */
export const CLAUDE_FILE_LIMIT = 100;
/** Claude Code cuts longer encoded folder names and adds a hash suffix (see the plan's Decisions). */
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

/** Title (custom-title, agent-name, ai-title, in that order; last one wins) and the first real user message. */
export function parseClaudeSession(text: string): ParsedClaudeSession {
  let custom: string | null = null;
  let agent: string | null = null;
  let ai: string | null = null;
  let firstPrompt: string | null = null;
  for (const line of text.split('\n')) {
    // Skip lines that cannot matter before parsing (tool results can be megabytes).
    const wantsTitle = line.includes('"custom-title"') || line.includes('"agent-name"') || line.includes('"ai-title"');
    if (!wantsTitle && !(firstPrompt === null && line.includes('"type":"user"'))) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    switch (entry.type) {
      case 'custom-title':
        custom = keep(entry.customTitle) ?? custom;
        break;
      case 'agent-name':
        agent = keep(entry.agentName) ?? agent;
        break;
      case 'ai-title':
        ai = keep(entry.aiTitle) ?? ai;
        break;
      case 'user': {
        if (firstPrompt !== null || entry.isMeta === true || entry.isSidechain === true) break;
        const message = entry.message as { content?: unknown } | undefined;
        const raw = firstText(message?.content);
        if (raw === null || raw.trimStart().startsWith('<')) break;
        firstPrompt = keep(raw);
        break;
      }
    }
  }
  return { title: custom ?? agent ?? ai, firstPrompt };
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  title: string | null;
}
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<ClaudeSessionRow[]>>();

/** The recent sessions in `dir`, newest first; only those with a title or a first message. */
export function listClaudeSessions(dir: string, limit = CLAUDE_SESSION_LIMIT): Promise<ClaudeSessionRow[]> {
  const pending = inFlight.get(dir);
  if (pending) return pending;
  const run = listUncached(dir, limit).finally(() => inFlight.delete(dir));
  inFlight.set(dir, run);
  return run;
}

async function listUncached(dir: string, limit: number): Promise<ClaudeSessionRow[]> {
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
  // Forget cached titles of files that are gone.
  const present = new Set(files.map((f) => f.path));
  const prefix = join(dir, '');
  for (const key of cache.keys()) if (key.startsWith(prefix) && !present.has(key)) cache.delete(key);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const rows: ClaudeSessionRow[] = [];
  let examined = 0;
  for (const file of files) {
    // Reading stops at `limit` rows or CLAUDE_FILE_LIMIT files, whichever comes first.
    if (rows.length >= limit || examined >= CLAUDE_FILE_LIMIT) break;
    examined++;
    if (file.size === 0) continue;
    let title: string | null;
    const hit = cache.get(file.path);
    if (hit && hit.mtimeMs === file.mtimeMs && hit.size === file.size) {
      title = hit.title;
    } else {
      try {
        const parsed = parseClaudeSession(await fs.readFile(file.path, 'utf8'));
        title = parsed.title ?? parsed.firstPrompt;
      } catch {
        continue;
      }
      cache.set(file.path, { mtimeMs: file.mtimeMs, size: file.size, title });
    }
    if (title) rows.push({ id: file.id, title, mtime: file.mtimeMs });
  }
  return rows;
}

/** Test hook: forget the cached titles. */
export function clearClaudeSessionCache(): void {
  cache.clear();
}

/** Test hook: how many titles are cached. */
export function claudeSessionCacheSize(): number {
  return cache.size;
}
