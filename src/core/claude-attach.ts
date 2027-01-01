// `claude attach <ref>` clients in the process table: which Mindal sessions show a Claude Code
// session that runs under Claude's background supervisor. Host-free and without I/O: the core
// gives the process table (`process-table.ts`) and each session's PTY root pid. Also which sessions
// run an agent (Claude Code, Codex or Kiro CLI) at all.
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

/** Claude Code options that take a value in the next word (`--model haiku`); others take none or `--opt=value`. */
const VALUE_OPTIONS = new Set([
  '--model',
  '--fallback-model',
  '--settings',
  '--setting-sources',
  '--add-dir',
  '--agent',
  '--agents',
  '--permission-mode',
  '--effort',
  '--mcp-config',
  '--plugin-dir',
  '--append-system-prompt',
  '--system-prompt',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--output-format',
  '--input-format',
  '--session-id',
  '--debug-file',
]);

/**
 * Whether a command line runs Claude Code: its program is `claude` (any path, `.exe`, the native
 * installer's `…/claude/versions/<v>`), or a JS runtime (`node`, `bun`) whose script (after the
 * runtime's own options) is Claude Code's.
 */
export function isClaudeCommandLine(commandLine: string): boolean {
  return runs(commandLine, isClaudeBinary, isClaudeScript);
}

/** A script that is Codex: `…/codex` or the npm launcher `…/@openai/codex/bin/codex.js`. */
function isCodexScript(path: string): boolean {
  return programBase(path) === 'codex' || pathParts(path).slice(-4).join('/') === '@openai/codex/bin/codex.js';
}

/**
 * Whether a command line runs Codex: its program is `codex` (any path, `.exe`), or a JS runtime
 * whose script is Codex's (the rules of `isCodexProcess` in `src/cli/hook-guard.ts`).
 */
export function isCodexCommandLine(commandLine: string): boolean {
  return runs(commandLine, (path) => programBase(path) === 'codex', isCodexScript);
}

/**
 * Whether a command line runs Kiro CLI: its program is `kiro-cli` (any path, `.exe`). The `bun` and
 * `node` it starts from its runtime folder are not it (`isKiroProcess` in `src/cli/hook-guard.ts`).
 */
export function isKiroCommandLine(commandLine: string): boolean {
  const program = splitCommandLine(commandLine.trim())[0];
  return program !== undefined && programBase(program) === 'kiro-cli';
}

/** Whether a command line's program is `isBinary`, or a JS runtime whose script (after its own options) is `isScript`. */
function runs(commandLine: string, isBinary: (path: string) => boolean, isScript: (path: string) => boolean): boolean {
  const words = splitCommandLine(commandLine.trim());
  if (words.length === 0) return false;
  if (isBinary(words[0]!)) return true;
  if (!RUNTIMES.has(programBase(words[0]!))) return false;
  const script = words.slice(1).find((word) => !word.startsWith('-'));
  return script !== undefined && isScript(script);
}

/**
 * The `<ref>` of a `claude attach <ref>` command line, else null. The program is `claude` (any
 * path, `.exe`, the native installer's `…/claude/versions/<v>`) or a JS runtime (`node`, `bun`)
 * running Claude Code's script. Options before `attach` are skipped, with one value word for the
 * options that take one (`--model haiku`); any other word before `attach` (a prompt, another
 * subcommand) means it is not an attach client. After `attach`, exactly one word may be neither
 * an option nor a known option's value: the ref. More than one means a prompt (`ps` prints the
 * arguments unquoted: `claude "attach 9cb27d19 to the ticket"` shows as `claude attach 9cb27d19 to
 * the ticket`), as does an unknown option given its value as the next word (`--foo bar`; `--foo=bar`
 * is fine). Known limit: on macOS/Linux `claude "attach 9cb27d19"` (a one-word prompt after
 * `attach`) looks exactly like `claude attach 9cb27d19` and counts as an attach client.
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
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (word === 'attach') break;
    if (!word.startsWith('-')) return null; // a prompt or another subcommand
    if (VALUE_OPTIONS.has(word)) i++; // its value
  }
  if (i >= words.length) return null;
  // `attach` takes one ref: a second positional word means the line is a prompt.
  let ref: string | null = null;
  for (i++; i < words.length; i++) {
    const word = words[i]!;
    if (!word.startsWith('-')) {
      if (ref !== null) return null;
      ref = word;
    } else if (VALUE_OPTIONS.has(word)) i++;
  }
  return ref;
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
  return sessionsRunning(table, sessionRoots, (commandLine) => {
    if (!commandLine.includes('attach')) return false; // most rows: no need to split them
    const ref = parseClaudeAttach(commandLine);
    return ref !== null && refMatches(ref, claudeSession, jobId);
  });
}

/** The Mindal sessions where Claude Code (an attach client too), Codex or Kiro CLI runs, in the order of `sessionRoots`. */
export function agentSessions(table: readonly ProcessEntry[], sessionRoots: ReadonlyMap<SessionId, number>): SessionId[] {
  return sessionsRunning(
    table,
    sessionRoots,
    (commandLine) => isClaudeCommandLine(commandLine) || isCodexCommandLine(commandLine) || isKiroCommandLine(commandLine),
  );
}

/** The Mindal sessions whose PTY root process is (or is an ancestor of) a process whose command line `matches`. */
function sessionsRunning(
  table: readonly ProcessEntry[],
  sessionRoots: ReadonlyMap<SessionId, number>,
  matches: (commandLine: string) => boolean,
): SessionId[] {
  const parents = new Map<number, number>();
  for (const row of table) parents.set(row.pid, row.ppid);
  const sessionOfRoot = new Map<number, SessionId>();
  for (const [id, pid] of sessionRoots) sessionOfRoot.set(pid, id);
  const found = new Set<SessionId>();
  for (const row of table) {
    if (!matches(row.commandLine)) continue;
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
