// `claude attach <ref>` clients in the process table: which Mindal sessions show a Claude Code
// session that runs under Claude's background supervisor. Host-free and without I/O: the core
// gives the process table (`process-table.ts`) and each session's PTY root pid.
import type { ProcessEntry } from './process-table';
import type { SessionId } from './protocol';

/** A UUID prefix shorter than this never matches (`claude attach` takes a job id or 8+ characters). */
export const MIN_SESSION_PREFIX = 8;

/** JS runtimes that may run Claude Code's script. */
const RUNTIMES = new Set(['node', 'nodejs', 'bun']);

/**
 * Splits a command line into words: whitespace separates, double quotes group (Windows quotes paths
 * with spaces, `"C:\Program Files\…\claude.exe" attach 9cb27d19`); backslashes are kept as they are.
 * `ps` prints the arguments unquoted, so a path with spaces there splits (a known limit).
 */
export function splitCommandLine(commandLine: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quoted = false;
  for (const ch of commandLine) {
    if (ch === '"') {
      quoted = !quoted;
      inWord = true;
    } else if (!quoted && /\s/.test(ch)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** The path's parts, split on `/` and `\`, lower case. */
function pathParts(path: string): string[] {
  return path.toLowerCase().split(/[\\/]+/).filter((part) => part !== '');
}

/** The file name without `.exe` (lower case). */
function programBase(path: string): string {
  return (pathParts(path).at(-1) ?? '').replace(/\.exe$/, '');
}

/** `claude`, `claude.exe`, or the native installer's `…/claude/versions/<version>`. */
function isClaudeBinary(path: string): boolean {
  if (programBase(path) === 'claude') return true;
  const parts = pathParts(path);
  return parts.length >= 3 && parts.at(-2) === 'versions' && parts.at(-3) === 'claude';
}

/** A script that is Claude Code: `…/claude` (`.js` too) or `…/@anthropic-ai/claude-code/cli.js`. */
function isClaudeScript(path: string): boolean {
  const base = programBase(path);
  if (base === 'claude' || base === 'claude.js') return true;
  return pathParts(path).slice(-3).join('/') === '@anthropic-ai/claude-code/cli.js';
}

/**
 * The `<ref>` of a `claude attach <ref>` command line, else null. The program is `claude` (any
 * path, `.exe`, the native installer's `…/claude/versions/<v>`) or a JS runtime (`node`, `bun`)
 * running Claude Code's script. Options before `attach` (also an option's value, `--model haiku`)
 * and before the ref are skipped.
 */
export function parseClaudeAttach(commandLine: string): string | null {
  const words = splitCommandLine(commandLine.trim());
  if (words.length === 0) return null;
  let i: number;
  if (isClaudeBinary(words[0]!)) {
    i = 1;
  } else if (RUNTIMES.has(programBase(words[0]!))) {
    i = 1;
    while (i < words.length && words[i]!.startsWith('-')) i++; // the runtime's own options
    if (i >= words.length || !isClaudeScript(words[i]!)) return null;
    i++;
  } else {
    return null;
  }
  let afterOption = false;
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (word === 'attach') break;
    if (word.startsWith('-')) {
      afterOption = !word.includes('=');
      continue;
    }
    // A word that is not an option: the value of the option before it, or another subcommand.
    if (!afterOption) return null;
    afterOption = false;
  }
  if (i >= words.length) return null;
  for (i++; i < words.length; i++) {
    if (!words[i]!.startsWith('-')) return words[i]!;
  }
  return null;
}

/**
 * Whether an attach ref names this Claude session: equal to its job id, or a prefix of at least
 * `MIN_SESSION_PREFIX` characters of its UUID (the whole UUID too). Case-insensitive.
 */
export function refMatches(ref: string, claudeSession: string | undefined, jobId: string | undefined): boolean {
  const wanted = ref.toLowerCase();
  if (wanted === '') return false;
  if (jobId && wanted === jobId.toLowerCase()) return true;
  return !!claudeSession && wanted.length >= MIN_SESSION_PREFIX && claudeSession.toLowerCase().startsWith(wanted);
}

/**
 * The Mindal sessions whose PTY root process is (or is an ancestor of) a `claude attach` client of
 * this Claude session, in the order of `sessionRoots`.
 */
export function attachedSessions(
  table: readonly ProcessEntry[],
  sessionRoots: ReadonlyMap<SessionId, number>,
  claudeSession: string | undefined,
  jobId: string | undefined,
): SessionId[] {
  const parents = new Map<number, number>();
  for (const row of table) parents.set(row.pid, row.ppid);
  const sessionOfRoot = new Map<number, SessionId>();
  for (const [id, pid] of sessionRoots) sessionOfRoot.set(pid, id);
  const found = new Set<SessionId>();
  for (const row of table) {
    const ref = parseClaudeAttach(row.commandLine);
    if (ref === null || !refMatches(ref, claudeSession, jobId)) continue;
    const seen = new Set<number>();
    for (let pid: number | undefined = row.pid; pid !== undefined && pid > 0 && !seen.has(pid); pid = parents.get(pid)) {
      seen.add(pid);
      const session = sessionOfRoot.get(pid);
      if (session !== undefined) {
        found.add(session);
        break;
      }
    }
  }
  return [...sessionRoots.keys()].filter((id) => found.has(id));
}
