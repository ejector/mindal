// Claude Code's session files of a folder: `<config>/projects/<encoded cwd>/<uuid>.jsonl`.
// Host-free: plain Node. Reading never throws: a missing or unreadable folder or file gives no rows.
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { ClaudeSessionRow } from './types';

export const CLAUDE_SESSION_LIMIT = 30;
export const TITLE_MAX = 60;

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
  return join(configDir, 'projects', real.replace(/[^a-zA-Z0-9]/g, '-'));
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

function firstText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const first = content[0] as { type?: unknown; text?: unknown } | undefined;
    if (first && first.type === 'text' && typeof first.text === 'string') return first.text;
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
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const keep = (value: unknown): string | null => (typeof value === 'string' && clean(value) ? clean(value) : null);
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

/** The recent sessions in `dir`, newest first; only those with a title or a first message. */
export async function listClaudeSessions(dir: string, _now: number, limit = CLAUDE_SESSION_LIMIT): Promise<ClaudeSessionRow[]> {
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
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const rows: ClaudeSessionRow[] = [];
  for (const file of files) {
    // Files without a title are skipped and do not count: reading stops at `limit` rows.
    if (rows.length >= limit) break;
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
