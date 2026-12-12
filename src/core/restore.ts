// Which command lines come back after an app restart (`restore.enabled`, `restore.commands`) and
// how a `claude` line is typed again: `--resume <id>` in place of its prompt and session options.
// The shell integration reports each line (OSC 633 E); the core keeps a kept line per session.
// No Node APIs.
import { isClaudeSessionId } from './claude-id';

/** A shell word: as typed (`raw`) and with its quotes and escapes removed (`value`). */
interface Word {
  raw: string;
  value: string;
}

interface Line {
  words: Word[];
  /** An unquoted `;`, `&`, `|`, `&&`, `||` or newline joins commands. */
  chained: boolean;
  /** An unquoted `<` or `>` redirects input or output (`> log`, `2>&1`, `&>log`, `<<EOF`). */
  redirected: boolean;
}

const SPACE = /[ \t]/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The length of a line break at `line[i]` (`\n` or `\r\n`), else 0. */
function lineBreakAt(line: string, i: number): number {
  if (line[i] === '\n') return 1;
  return line[i] === '\r' && line[i + 1] === '\n' ? 2 : 0;
}

/**
 * Splits a command line into shell words the way POSIX shells quote (single and double quotes,
 * `$'…'`, backslashes; a backslash before a line break outside single quotes is a line
 * continuation and goes away), up to an unquoted `#` that starts a word (a comment). An unquoted
 * control operator makes the line chained; a redirection with `&` (`2>&1`, `&>`) does not.
 */
function parseLine(line: string): Line {
  const words: Word[] = [];
  let chained = false;
  let redirected = false;
  let raw = '';
  let value = '';
  let inWord = false;
  const end = (): void => {
    if (inWord) words.push({ raw, value });
    raw = '';
    value = '';
    inWord = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "'" || (c === '$' && line[i + 1] === "'")) {
      // '…' takes everything literally; $'…' (bash, zsh) has backslash escapes.
      const ansi = c === '$';
      let j = ansi ? i + 2 : i + 1;
      let text = '';
      while (j < line.length && line[j] !== "'") {
        if (ansi && line[j] === '\\' && j + 1 < line.length) {
          text += line[j + 1];
          j += 2;
        } else text += line[j++];
      }
      raw += line.slice(i, j + 1);
      value += text;
      inWord = true;
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      let rawText = '"';
      let text = '';
      while (j < line.length && line[j] !== '"') {
        const continuation = line[j] === '\\' ? lineBreakAt(line, j + 1) : 0;
        if (continuation > 0) {
          j += 1 + continuation;
        } else if (line[j] === '\\' && j + 1 < line.length && '$`"\\'.includes(line[j + 1]!)) {
          rawText += line.slice(j, j + 2);
          text += line[j + 1];
          j += 2;
        } else {
          rawText += line[j];
          text += line[j++];
        }
      }
      raw += rawText + (j < line.length ? '"' : '');
      value += text;
      inWord = true;
      i = j;
    } else if (c === '\\') {
      const continuation = lineBreakAt(line, i + 1);
      if (continuation > 0) {
        i += continuation;
        continue;
      }
      raw += line.slice(i, i + 2);
      value += line[i + 1] ?? '';
      inWord = true;
      i++;
    } else if (SPACE.test(c)) {
      end();
    } else if (c === '#' && !inWord) {
      break;
    } else if (c === ';' || c === '|' || c === '\n' || c === '\r') {
      chained = true;
      end();
    } else if (c === '&') {
      // `>&`, `<&` and `&>` redirect; any other `&` runs a command in the background or joins two.
      const before = raw.at(-1);
      if (before === '>' || before === '<' || line[i + 1] === '>') {
        redirected = true;
        raw += c;
        value += c;
        inWord = true;
      } else {
        chained = true;
        end();
      }
    } else {
      if (c === '<' || c === '>') redirected = true;
      raw += c;
      value += c;
      inWord = true;
    }
  }
  end();
  return { words, chained, redirected };
}

/** The index of the program's word: the first one that is not a `VAR=value` assignment (-1: none). */
function programIndex(words: Word[]): number {
  return words.findIndex((w) => !ASSIGNMENT.test(w.raw));
}

/** A program word's name: its last path part (either slash), quotes and a Windows extension removed. */
function programNameOf(word: Word): string {
  const base = word.raw.replace(/["']/g, '').split(/[\\/]/).pop() ?? '';
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/i, '');
}

/**
 * The program a command line runs: its first word after `VAR=value` assignments, as its last path
 * part (`/opt/homebrew/bin/claude` → `claude`); an alias by its own name. Null for an empty line.
 */
export function programOf(line: string): string | null {
  const words = parseLine(line).words;
  const at = programIndex(words);
  return at < 0 ? null : programNameOf(words[at]!) || null;
}

/**
 * A job-control line, which runs no program of its own: `foreground` for `fg` and `%…` (the job
 * it resumes ends or stops with it), `other` for `bg` and `jobs`; null for any other line,
 * a chained one included.
 */
export function jobControlLine(line: string): 'foreground' | 'other' | null {
  const parsed = parseLine(line.trim());
  const first = parsed.words[0];
  if (parsed.chained || first === undefined) return null;
  if (first.raw === 'fg' || first.raw.startsWith('%')) return 'foreground';
  return first.raw === 'bg' || first.raw === 'jobs' ? 'other' : null;
}

/** Whether a command line joins commands with `&&`, `||`, `;`, `|`, `&` or a newline (outside quotes). */
export function isChained(line: string): boolean {
  return parseLine(line).chained;
}

// ---------------------------------------------------------------------------------------------
// Claude Code's command line (`claude --help`, Claude Code 2.1)

type Arity = 'flag' | 'required' | 'optional' | 'variadic';

/** Claude's options that take a value: `<value>` (required), `[value]` (optional), `<values...>`. */
const CLAUDE_OPTIONS: Readonly<Record<string, Arity>> = {
  '--add-dir': 'variadic',
  '--agent': 'required',
  '--agents': 'required',
  '--allowedTools': 'variadic',
  '--allowed-tools': 'variadic',
  '--append-system-prompt': 'required',
  '--append-system-prompt-file': 'required',
  '--autocompact': 'required',
  '--betas': 'variadic',
  '--cloud': 'optional',
  '--debug': 'optional',
  '--debug-file': 'required',
  '--disallowedTools': 'variadic',
  '--disallowed-tools': 'variadic',
  '--effort': 'required',
  '--environment': 'required',
  '--fallback-model': 'required',
  '--file': 'variadic',
  '--from-pr': 'optional',
  '--input-format': 'required',
  '--json-schema': 'required',
  '--max-budget-usd': 'required',
  '--max-turns': 'required',
  '--mcp-config': 'variadic',
  '--model': 'required',
  '--name': 'required',
  '--output-format': 'required',
  '--permission-mode': 'required',
  '--permission-prompt-tool': 'required',
  '--permission-prompts': 'required',
  '--plugin-dir': 'required',
  '--plugin-url': 'required',
  '--prompt-suggestions': 'optional',
  '--remote-control': 'optional',
  '--remote-control-session-name-prefix': 'required',
  '--resume': 'optional',
  '--session-id': 'required',
  '--setting-sources': 'required',
  '--settings': 'required',
  '--system-prompt': 'required',
  '--system-prompt-file': 'required',
  '--system-prompt-snapshot': 'required',
  '--teleport': 'optional',
  '--tools': 'variadic',
  '--worktree': 'optional',
};

/** Claude's short options by their long names. */
const CLAUDE_SHORT: Readonly<Record<string, string>> = {
  c: '--continue',
  d: '--debug',
  h: '--help',
  n: '--name',
  p: '--print',
  r: '--resume',
  v: '--version',
  w: '--worktree',
};

/** Claude's subcommands: a line running one (other than `attach`) is not kept. */
const CLAUDE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'accept-program',
  'agents',
  'attach',
  'auth',
  'auto-mode',
  'doctor',
  'gateway',
  'import',
  'install',
  'kill',
  'logs',
  'mcp',
  'plugin',
  'plugins',
  'purge',
  'respawn',
  'rm',
  'setup-token',
  'stop',
  'ultrareview',
  'update',
  'upgrade',
]);

/**
 * Options a resumed line drops: they pick or name the conversation (a PR's, a teleported one),
 * which `--resume <id>` does.
 */
const DROPPED_OPTIONS: ReadonlySet<string> = new Set(['--continue', '--resume', '--fork-session', '--session-id', '--from-pr', '--teleport']);

/** Options whose line is not kept: they run the conversation elsewhere (a cloud session), not in a local file. */
const UNKEPT_OPTIONS: ReadonlySet<string> = new Set(['--print', '--cloud']);

/** One parsed argument of a `claude` line. */
type ClaudeArg =
  /** An operand: the prompt or a subcommand and its arguments. */
  | { kind: 'operand'; words: Word[] }
  /** `--`: the words after it are operands. */
  | { kind: 'end'; words: Word[] }
  /** A long option (or one short option alone), with the words of its values. */
  | { kind: 'option'; name: string; values: string[]; words: Word[] }
  /** Short options in one word (`-cn name`): the last flag owns the values (inline or following words). */
  | { kind: 'cluster'; flags: Array<{ char: string; name: string }>; inline: string; values: string[]; words: Word[] };

const isOptionWord = (value: string): boolean => value.length > 1 && value.startsWith('-');

/**
 * Parses the arguments of a `claude` line the way Claude's command-line parser (commander) does:
 * a required value takes the next word, an optional one the next word that is no option, a
 * variadic one every following word up to an option; `--name=value` and `-nvalue` carry it inline.
 */
function parseClaudeArgs(words: Word[]): ClaudeArg[] {
  const args: ClaudeArg[] = [];
  let i = 0;
  /** The values of an option that takes them, from `words[i]` on (`inline`: a value in the option's own word). */
  const takeValues = (arity: Arity, inline: string | undefined): { values: string[]; words: Word[] } => {
    const values: string[] = [];
    const taken: Word[] = [];
    const take = (): void => {
      taken.push(words[i]!);
      values.push(words[i]!.value);
      i++;
    };
    if (inline !== undefined) {
      if (arity !== 'flag') values.push(inline);
      return { values, words: taken };
    }
    if (arity === 'required' || arity === 'variadic') {
      if (i < words.length) take();
    } else if (arity === 'optional') {
      if (i < words.length && !isOptionWord(words[i]!.value)) take();
    }
    if (arity === 'variadic') while (i < words.length && !isOptionWord(words[i]!.value)) take();
    return { values, words: taken };
  };
  while (i < words.length) {
    const word = words[i]!;
    const v = word.value;
    i++;
    if (v === '--') {
      args.push({ kind: 'end', words: [word] });
      while (i < words.length) args.push({ kind: 'operand', words: [words[i++]!] });
    } else if (v.startsWith('--')) {
      const eq = v.indexOf('=');
      const name = eq < 0 ? v : v.slice(0, eq);
      const arity = CLAUDE_OPTIONS[name] ?? 'flag';
      const taken = takeValues(arity, eq < 0 ? undefined : v.slice(eq + 1));
      args.push({ kind: 'option', name, values: taken.values, words: [word, ...taken.words] });
    } else if (isOptionWord(v)) {
      const flags: Array<{ char: string; name: string }> = [];
      let inline: string | undefined;
      let arity: Arity = 'flag';
      for (let k = 1; k < v.length; k++) {
        const char = v[k]!;
        const name = CLAUDE_SHORT[char] ?? `-${char}`;
        flags.push({ char, name });
        arity = CLAUDE_OPTIONS[name] ?? 'flag';
        if (arity !== 'flag') {
          if (k + 1 < v.length) inline = v.slice(k + 1);
          break;
        }
      }
      const taken = takeValues(arity, inline);
      if (flags.length === 1 && inline === undefined) {
        args.push({ kind: 'option', name: flags[0]!.name, values: taken.values, words: [word, ...taken.words] });
      } else {
        args.push({ kind: 'cluster', flags, inline: inline ?? '', values: taken.values, words: [word, ...taken.words] });
      }
    } else {
      args.push({ kind: 'operand', words: [word] });
    }
  }
  return args;
}

/** Every option name of the parsed arguments with its values (a cluster's last flag owns them). */
function* options(args: ClaudeArg[]): Generator<{ name: string; values: string[] }> {
  for (const arg of args) {
    if (arg.kind === 'option') yield arg;
    else if (arg.kind === 'cluster') {
      for (const [k, flag] of arg.flags.entries()) yield { name: flag.name, values: k === arg.flags.length - 1 ? arg.values : [] };
    }
  }
}

/** The first operand of a `claude` line when it names a subcommand, else null. */
function claudeSubcommand(args: ClaudeArg[]): string | null {
  const first = args.find((a) => a.kind === 'operand');
  const name = first?.words[0]?.value;
  return name !== undefined && CLAUDE_SUBCOMMANDS.has(name) ? name : null;
}

/** The `claude` line's arguments (after the program word), or null when the line runs another program. */
function claudeArgs(line: string): ClaudeArg[] | null {
  const words = parseLine(line).words;
  const at = programIndex(words);
  if (at < 0 || programNameOf(words[at]!) !== 'claude') return null;
  return parseClaudeArgs(words.slice(at + 1));
}

/**
 * The line to keep for a restart, or null: an empty or chained line, a program not in `commands`,
 * `claude -p`/`--print`, `claude --cloud`, a `claude` line with a redirection (`> log`, `2>&1`),
 * or a `claude` subcommand other than `attach`. A kept line is the line as typed, without the
 * spaces around it.
 */
export function keptLine(line: string, commands: readonly string[]): string | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  const parsed = parseLine(trimmed);
  if (parsed.chained) return null;
  const program = programOf(trimmed);
  if (program === null || !commands.includes(program)) return null;
  const args = claudeArgs(trimmed);
  if (args) {
    // Its resume line could not tell a redirection's words from Claude's arguments.
    if (parsed.redirected) return null;
    for (const option of options(args)) if (UNKEPT_OPTIONS.has(option.name)) return null;
    const subcommand = claudeSubcommand(args);
    if (subcommand !== null && subcommand !== 'attach') return null;
  }
  return trimmed;
}

/**
 * The Claude session id a `claude` line names: its `--session-id`, else (without `--fork-session`,
 * which starts a new id) the session of `--resume`/`-r`; only a UUID counts (the last one given
 * wins, as in Claude). Null for another line or none.
 */
export function claudeLineId(line: string): string | null {
  const args = claudeArgs(line);
  if (!args) return null;
  let sessionId: string | null = null;
  let resumed: string | null = null;
  let fork = false;
  for (const option of options(args)) {
    const value = option.values[0];
    if (option.name === '--session-id' && value !== undefined) sessionId = isClaudeSessionId(value) ? value : null;
    else if (option.name === '--resume') resumed = isClaudeSessionId(value) ? value : null;
    else if (option.name === '--fork-session') fork = true;
  }
  return sessionId ?? (fork ? null : resumed);
}

/** Whether a line is a `claude attach …` line (a restart types it as it is, with no Claude id). */
export function isClaudeAttachLine(line: string): boolean {
  const args = claudeArgs(line.trim());
  return args !== null && claudeSubcommand(args) === 'attach';
}

/**
 * The `claude` line to type after a restart: the line's `VAR=value` words, program and options as
 * typed, without its prompt (and any other operand), `-c`/`--continue`, `-r`/`--resume [id]`,
 * `--fork-session`, `--session-id <id>`, `--from-pr [value]` and `--teleport [session]`, with
 * `--resume <id>` at the end. A `claude attach …`
 * line comes back as it is (its background session outlives Mindal).
 */
export function claudeResumeLine(line: string, id: string): string {
  const trimmed = line.trim();
  const words = parseLine(trimmed).words;
  const at = programIndex(words);
  const args = claudeArgs(trimmed);
  if (!args || claudeSubcommand(args) === 'attach') return trimmed;
  const out = words.slice(0, at + 1).map((w) => w.raw);
  for (const arg of args) {
    if (arg.kind === 'option') {
      if (!DROPPED_OPTIONS.has(arg.name)) out.push(...arg.words.map((w) => w.raw));
    } else if (arg.kind === 'cluster') {
      const kept = arg.flags.filter((f) => !DROPPED_OPTIONS.has(f.name));
      if (kept.length === arg.flags.length) {
        out.push(...arg.words.map((w) => w.raw));
        continue;
      }
      if (kept.length === 0) continue;
      // The last flag owns the values: dropped with it, or kept as they were.
      const ownerKept = kept.at(-1) === arg.flags.at(-1);
      out.push(`-${kept.map((f) => f.char).join('')}${ownerKept ? arg.inline : ''}`);
      if (ownerKept) out.push(...arg.words.slice(1).map((w) => w.raw));
    }
  }
  out.push('--resume', id);
  return out.join(' ');
}
