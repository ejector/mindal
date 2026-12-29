// Links in a terminal's text (docs/plans/2026-12-29-clickable-paths.md): `findLinkCandidates` finds
// the URLs and everything that may be a file's path, several readings of the same text included;
// main says which paths exist (`terminal-paths.ts`), and `pickLinks` keeps those. Every scan is
// linear in the text, which is bounded. No Node APIs, no DOM (the renderer imports it).

/** The longest text searched for links, in UTF-16 units; the rest of a longer one is not read. */
export const MAX_LINK_TEXT = 8192;
/** The most path candidates of one text, and the most paths main looks up in one request. */
export const MAX_PATH_CANDIDATES = 256;
/** The longest path looked up. */
export const MAX_PATH_LENGTH = 4096;
/** How deep brackets inside one word are read. */
const MAX_BRACKET_DEPTH = 4;

/** What a path names. */
export type PathKind = 'file' | 'folder';

/** `start` and `end` are offsets into the text; a path's position suffix is inside them. */
export interface UrlCandidate {
  start: number;
  end: number;
  kind: 'url';
  url: string;
}

export interface PathCandidate {
  start: number;
  end: number;
  kind: 'path';
  /** The path as printed, without its position and shell escapes; at most `MAX_PATH_LENGTH`. */
  path: string;
  /** 1-based; null when the text names no position. */
  line: number | null;
  column: number | null;
}

export type LinkCandidate = UrlCandidate | PathCandidate;
export type Link = UrlCandidate | (PathCandidate & { found: PathKind });

export interface LinkTextOptions {
  /** The app runs on Windows: `\` separates folders, `C:\` starts a path, and there are no `\ ` escapes. */
  windows: boolean;
  /** Only the candidates that touch this part of the text (the row under the pointer). */
  within?: { start: number; end: number };
}

interface Position {
  end: number;
  line: number;
  column: number | null;
}

/** Ends a word and a URL: white space, control and icon characters, quotes, `<`, `>`, `|`, arrows, box drawing. */
const HARD = /[\s\p{Cc}\p{Co}"`“”„«»‘’<>|\u200b\u2190-\u21ff\u2500-\u259f]/gu;
const WORD = /[\p{L}\p{N}_]/u;
const PAIRS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const OPENERS = '([{';
const CLOSERS = ')]}';
/** Separate paths inside a word (outside brackets); a path that contains one is tried whole first. */
const SEPARATORS = ",;:='&，；：。、（）【】「」『』";
/** Prose puts them between words without spaces: a path may end before one and start after it. */
const DASHES = '—–';
const TRAILING = ".,;:!?'*…@=&，；：。、（）【】「」『』！？";
const LEADING = "',;:!*=&，；：。、（）【】「」『』";
const URL_TRAILING = '.,;:!?*…([{';
/** End a URL besides `HARD`: Chinese and Japanese text goes on after its punctuation without a space. */
const URL_END = "'\\，；：。、（）【】「」『』！？";
/** The prefix of a Python string (`b'…'`, `rf'…'`) at the end of a text, and nothing else of a word. */
const STRING_PREFIX = /(?:^|[^\p{L}\p{N}_./-])(?:[bfru]|[bf]r|r[bf])$/iu;

const COLON_POSITION = /:(\d{1,9})(?![\p{L}\p{N}_])(?::(\d{1,9})(?![\p{L}\p{N}_]))?(?:[-–]\d{1,9}(?![\p{L}\p{N}_]))?/uy;
const PAREN_POSITION = /\((\d{1,9})(?:, ?(\d{1,9}))?(?:,\d{1,9}){0,2}\)/y;
const HASH_POSITION = /#L(\d{1,9})(?:C(\d{1,9}))?(?:-L?\d{1,9}(?:C\d{1,9})?)?(?![\p{L}\p{N}_])/uy;
const PYTHON_POSITION = /, line (\d{1,9})(?![\p{L}\p{N}_])/uy;

/** The position suffix that starts at `at` (`:42`, `:42:7`, `:42-50`, `(42)`, `(42,7)`, `#L42`). */
function readPosition(text: string, at: number): Position | null {
  switch (text[at]) {
    case ':':
      return matchPosition(COLON_POSITION, text, at);
    case '(':
      return matchPosition(PAREN_POSITION, text, at);
    case '#':
      return matchPosition(HASH_POSITION, text, at);
    default:
      return null;
  }
}

function matchPosition(pattern: RegExp, text: string, at: number): Position | null {
  pattern.lastIndex = at;
  const match = pattern.exec(text);
  const line = Number(match?.[1] ?? 0);
  if (!match || line === 0) return null;
  // Some programs count columns from 0: such a column is not kept.
  return { end: at + match[0].length, line, column: Number(match[2] ?? 0) || null };
}

class LinkScanner {
  readonly found: LinkCandidate[] = [];
  private readonly seen = new Set<string>();
  private paths = 0;
  /** Ends a word: `HARD` characters (but an escaped space) and URLs. */
  private readonly hard: Uint8Array;
  /** URLs: no path crosses one. The number of URL characters before each offset. */
  private readonly urlsBefore: Int32Array;
  /** Characters after a shell's `\`: part of a name, whatever they are. */
  private readonly escaped: Uint8Array;
  /** The other bracket of a pair, -1 for none. */
  private readonly match: Int32Array;
  /** Separators that glue what follows to the text before: `<dir>/a`, `"$dir"/a`. */
  private readonly glued: Uint8Array;
  private readonly gitHeader: boolean;

  constructor(
    private readonly text: string,
    private readonly options: LinkTextOptions,
  ) {
    const length = text.length;
    this.hard = new Uint8Array(length);
    this.urlsBefore = new Int32Array(length + 1);
    this.escaped = new Uint8Array(length);
    this.match = new Int32Array(length).fill(-1);
    this.glued = new Uint8Array(length + 1);
    this.gitHeader = /^\s*(?:diff --git|---|\+\+\+) /.test(text);
  }

  scan(): LinkCandidate[] {
    const { text, hard } = this;
    this.markCharacters();
    this.findUrls();
    this.matchBrackets();
    this.readQuotes();
    this.readParentheses();
    this.readGitHeader();
    let start = 0;
    for (let i = 0; i <= text.length; i++) {
      if (i < text.length && !hard[i]) continue;
      // `src/<name>.ts` names no folder `src/`.
      if (i > start && !(text[i] === '<' && this.isSeparator(i - 1))) this.readWord(start, i, 0);
      start = i + 1;
    }
    return this.found;
  }

  private isSeparator(i: number): boolean {
    return this.text[i] === '/' || (this.options.windows && this.text[i] === '\\');
  }

  /** An apostrophe inside a word (`don't`) quotes nothing; the one of `b'src/a.ts'` does. */
  private isApostrophe(i: number): boolean {
    const { text } = this;
    if (text[i] !== "'" || i === 0 || !WORD.test(text[i - 1]!) || !WORD.test(text[i + 1] ?? '')) return false;
    return !STRING_PREFIX.test(text.slice(Math.max(0, i - 3), i));
  }

  private markCharacters(): void {
    const { text, hard, escaped, glued } = this;
    for (const match of text.matchAll(HARD)) hard.fill(1, match.index, match.index + match[0].length);
    if (!this.options.windows) {
      for (let i = 0; i < text.length - 1; i++) {
        if (text[i] !== '\\') continue;
        i++;
        if (text[i] === '"' || text[i] === '`') continue; // a quote inside a quoted string (JSON)
        escaped[i] = 1;
        if (text[i] === ' ' && i > 1 && !hard[i - 2]) hard[i] = 0;
      }
    }
    let angle = false;
    const quotes = new Map<string, number>();
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '<') angle = true;
      else if (ch === '>') {
        if (angle) glued[i + 1] = 1;
        angle = false;
      } else if (/\s/.test(ch)) angle = false;
      else if ((ch === '"' || ch === '`' || ch === "'") && !escaped[i] && !this.isApostrophe(i)) {
        const count = (quotes.get(ch) ?? 0) + 1;
        quotes.set(ch, count);
        if (count % 2 === 0 && /[^\s([{,;:=]/.test(text[i - 1] ?? ' ')) glued[i + 1] = 1;
      } else if (CLOSERS.includes(ch)) glued[i + 1] = 1;
    }
  }

  private findUrls(): void {
    const { text, hard, urlsBefore } = this;
    const marks = new Uint8Array(text.length);
    const pattern = /https?:\/\//gi;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      const start = match.index;
      if (start > 0 && /[A-Za-z0-9]/.test(text[start - 1]!)) continue;
      const open: Record<string, number> = { '(': 0, '[': 0, '{': 0 };
      let end = pattern.lastIndex;
      for (; end < text.length; end++) {
        const ch = text[end]!;
        if (hard[end] || URL_END.includes(ch)) break;
        if (OPENERS.includes(ch)) open[ch]!++;
        else if (CLOSERS.includes(ch) && --open[PAIRS[ch]!]! < 0) break;
      }
      while (end > start && URL_TRAILING.includes(text[end - 1]!)) end--;
      const url = text.slice(start, end);
      if (isWebUrl(url) && this.isWithin(start, end)) this.found.push({ start, end, kind: 'url', url });
      const stop = Math.max(end, pattern.lastIndex);
      marks.fill(1, start, stop);
      pattern.lastIndex = stop;
    }
    for (let i = 0; i < text.length; i++) {
      if (marks[i]) hard[i] = 1;
      urlsBefore[i + 1] = urlsBefore[i]! + marks[i]!;
    }
  }

  private matchBrackets(): void {
    const { text, escaped, match } = this;
    const open: number[] = [];
    for (let i = 0; i < text.length; i++) {
      if (escaped[i]) continue;
      const ch = text[i]!;
      if (OPENERS.includes(ch)) open.push(i);
      else if (CLOSERS.includes(ch) && open.length > 0 && text[open.at(-1)!] === PAIRS[ch]) {
        const start = open.pop()!;
        match[start] = i;
        match[i] = start;
      }
    }
  }

  /** The texts between two quotes; what follows the second may be a position (`"a.py", line 42`). */
  private readQuotes(): void {
    const { text, escaped } = this;
    const last = new Map<string, number>();
    const opened: Record<string, string> = { '”': '“', '’': '‘', '»': '«' };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (!'"\'`“”‘’«»'.includes(ch) || escaped[i] || this.isApostrophe(i)) continue;
      const opener = opened[ch] ?? ch;
      const start = last.get(opener);
      last.delete(opener);
      last.set(ch, i);
      if (start === undefined || !this.isPhrase(start + 1, i)) continue;
      // In JSON inside a string both quotes are escaped: `\"my docs/a.ts\"`.
      let end = i;
      for (let back = 1; end > start + 1 && text[start - back] === '\\' && text[i - back] === '\\'; back++) end--;
      this.readSpan(start + 1, end, true);
      const position = matchPosition(PYTHON_POSITION, text, i + 1) ?? readPosition(text, i + 1);
      if (position) this.add(start + 1, end, position, true);
    }
  }

  /** Paths with spaces in parentheses: `Read(my docs/a b.md)`, also `Read(my docs/a b.md · lines 1-50)`. */
  private readParentheses(): void {
    const { text, match } = this;
    const ends: number[] = [];
    for (let i = 0; i < text.length; i++) {
      while (ends.length > 0 && ends.at(-1)! <= i) ends.pop();
      const end = match[i]!;
      if (text[i] !== '(' || end < i) continue;
      ends.push(end);
      if (ends.length > MAX_BRACKET_DEPTH || !this.isPhrase(i + 1, end)) continue;
      const content = text.slice(i + 1, end);
      if (!content.includes(' ')) continue; // a word, read as one
      this.readSpan(i + 1, end);
      const note = content.indexOf(' · ');
      if (note > 0) this.readSpan(i + 1, i + 1 + note);
    }
  }

  /** `--- a/my file.ts`: git does not quote spaces there. */
  private readGitHeader(): void {
    const match = this.gitHeader && /^\s*(?:---|\+\+\+) (?=[ab]\/)/.exec(this.text);
    if (match) this.readSpan(match[0].length, this.text.trimEnd().length, true);
  }

  /** A quoted or bracketed text that may be a path: it neither starts nor ends with a space. */
  private isPhrase(start: number, end: number): boolean {
    return end > start && end - start <= MAX_PATH_LENGTH && !/\s/.test(this.text[start]!) && !/\s/.test(this.text[end - 1]!);
  }

  /**
   * The readings of a word without spaces, from the widest: the whole word, what unmatched brackets
   * leave of it (`Read(app/[id]/a.ts`), the parts between commas, colons and `key=`, what follows a
   * dash in them, the pieces around brackets, and the same inside each pair of brackets.
   */
  private readWord(from: number, to: number, depth: number): void {
    const [start, end] = this.trim(from, to);
    if (start >= end) return;
    this.readTrimmed(start, end);
    let chunk = start;
    for (let i = start; i <= end; i++) {
      if (i < end) {
        if (this.escaped[i] || !this.isBracket(i)) continue;
        const other = this.match[i]!;
        if (other > i && other < end) {
          i = other;
          continue;
        }
      }
      if (i > chunk) this.readChunk(chunk, i, depth);
      chunk = i + 1;
    }
  }

  /** A stretch of a word whose brackets are all paired. */
  private readChunk(start: number, end: number, depth: number): void {
    const { text, match } = this;
    this.readTrimmed(start, end);
    let part = start;
    let piece = start;
    let keyed = false;
    for (let i = start; i <= end; i++) {
      if (i < end && this.escaped[i]) continue;
      if (i === end || this.isWordSeparator(i)) {
        if (piece > part) this.readPiece(piece, i);
        this.readTrimmed(part, i);
        this.readAfterDashes(part, i);
        if (i < end && text[i] === '=' && !keyed) {
          keyed = true;
          this.readTrimmed(i + 1, end);
        }
        // The numbers of a position are no names.
        const position = i > part && i < end ? readPosition(text, i) : null;
        if (position && position.end <= end) i = position.end - 1;
        part = piece = i + 1;
      } else if (this.isBracket(i)) {
        this.readPiece(piece, i);
        const position = i > piece ? readPosition(text, i) : null;
        if (!position && depth < MAX_BRACKET_DEPTH) this.readWord(i + 1, match[i]!, depth + 1);
        i = match[i]!;
        piece = i + 1;
      }
    }
  }

  /**
   * What follows the dashes of prose in a part (`docs—src/a.ts`): all of it after the first dash,
   * whose name may hold more of them, and each stretch up to the next one. The brackets of a part
   * are all paired; the dashes inside them are read with their content.
   */
  private readAfterDashes(start: number, end: number): void {
    let from: number | null = null;
    for (let i = start; i < end; i++) {
      if (this.escaped[i]) continue;
      if (this.isBracket(i)) {
        i = this.match[i]!;
        continue;
      }
      if (!DASHES.includes(this.text[i]!)) continue;
      if (from === null) this.readTrimmed(i + 1, end);
      else this.readTrimmed(from, i);
      from = i + 1;
    }
    if (from !== null) this.readTrimmed(from, end);
  }

  /** A stretch beside brackets; the `src/` of `src/{a,b}.ts` is only a part of a path. */
  private readPiece(start: number, end: number): void {
    if (end > start && !(OPENERS.includes(this.text[end] ?? ' ') && this.isSeparator(end - 1))) this.readTrimmed(start, end);
  }

  private readTrimmed(from: number, to: number): void {
    const [start, end] = this.trim(from, to);
    if (start >= end) return;
    this.readSpan(start, end);
    if (this.text[start] === '@') this.readSpan(start + 1, end);
  }

  /**
   * The path `start..end`, and the paths that a position inside it or right after it ends, or the
   * `\n` or `\t` of a printed string (`"src/a.ts\nnext"`), or what prose and markdown put right
   * after a path (`isAfterPath`). Of several such places the first and the last are read, and the
   * first `#`: the name before a heading's anchor and the anchor may both hold dashes.
   */
  private readSpan(start: number, end: number, literal = false): void {
    if (start >= end || !this.canStart(start)) return;
    this.add(start, end, null, literal);
    let first: number | null = null;
    let last: number | null = null;
    let stringEscape: number | null = null;
    let firstAfter: number | null = null;
    let lastAfter: number | null = null;
    let firstAnchor: number | null = null;
    for (let i = start + 1; i <= end; i++) {
      const ch = this.text[i];
      if (i < end && this.isAfterPath(i, end)) {
        firstAfter ??= i;
        lastAfter = i;
        if (ch === '#') firstAnchor ??= i;
      }
      if (stringEscape === null && i < end && this.escaped[i] && /[\p{L}\p{N}]/u.test(ch!)) stringEscape = i - 1;
      if ((ch !== ':' && ch !== '(' && ch !== '#') || this.escaped[i]) continue;
      const position = readPosition(this.text, i);
      if (!position) continue;
      first ??= i;
      last = i;
      i = position.end - 1;
    }
    if (first !== null) this.add(start, first, readPosition(this.text, first), literal);
    if (last !== null && last !== first) this.add(start, last, readPosition(this.text, last), literal);
    for (const cut of new Set([stringEscape, firstAfter, lastAfter, firstAnchor])) {
      if (cut === null) continue;
      const [from, to] = this.trim(start, cut);
      if (from === start && to > start) this.add(start, to, null, literal);
    }
  }

  /**
   * Whether a path may end before `i`, inside a word that ends at `end`: at a dash of prose
   * (`src/a.ts—which`), a possessive that ends the word (`src/a.ts's`) or a heading's anchor
   * (`src/a.md#install`). A name may hold all of these, so the longer readings are looked up too.
   */
  private isAfterPath(i: number, end: number): boolean {
    const { text } = this;
    if (this.escaped[i]) return false;
    if (DASHES.includes(text[i]!)) return true;
    switch (text[i]) {
      case '#':
        return !this.isSeparator(i - 1); // `src/#a.ts#` names no folder `src/`
      case "'":
        return text[i + 1] === 's' && (i + 2 === end || `${DASHES}#`.includes(text[i + 2] ?? ' '));
      default:
        return false;
    }
  }

  /** Whether a path may start here: not in the middle of one (`<dir>/a`, `{a,b}/c`) or of a URL (`ssh://`). */
  private canStart(i: number): boolean {
    if (!this.isSeparator(i)) return true;
    return !this.glued[i] && !(this.text[i - 1] === ':' && this.text.startsWith('//', i));
  }

  private isBracket(i: number): boolean {
    return OPENERS.includes(this.text[i]!) || CLOSERS.includes(this.text[i]!);
  }

  private isWordSeparator(i: number): boolean {
    const { text } = this;
    if (!SEPARATORS.includes(text[i]!) || this.isApostrophe(i)) return false;
    if (text[i] !== ':') return true;
    // The colons of `C:\` and of `file:/` are inside a path.
    if (this.options.windows && this.isSeparator(i + 1) && /(?:^|[^A-Za-z0-9_])[A-Za-z]$/.test(text.slice(Math.max(0, i - 2), i))) return false;
    return !(text[i + 1] === '/' && /(?:^|[^A-Za-z0-9_])file$/i.test(text.slice(Math.max(0, i - 5), i)));
  }

  /** Without the punctuation around it: quotes, commas, a sentence's end, brackets paired outside. */
  private trim(start: number, end: number): [number, number] {
    const { text, escaped, match } = this;
    for (; end > start && !escaped[end - 1]; end--) {
      const ch = text[end - 1]!;
      if (ch === '.') {
        let dots = end - 1;
        while (dots > start && text[dots - 1] === '.') dots--;
        if (end - dots < 3 && (dots === start || /[/\\]/.test(text[dots - 1]!))) break; // `src/..`
        end = dots + 1;
        continue;
      }
      const loose = CLOSERS.includes(ch) && (match[end - 1]! < start || match[end - 1]! >= end);
      if (!loose && !TRAILING.includes(ch) && !OPENERS.includes(ch) && !(ch === '\\' && !this.options.windows)) break;
    }
    for (; start < end; start++) {
      const ch = text[start]!;
      const loose = OPENERS.includes(ch) && (match[start]! < start || match[start]! >= end);
      if (!loose && !LEADING.includes(ch) && !CLOSERS.includes(ch)) break;
    }
    return [start, end];
  }

  private isWithin(start: number, end: number): boolean {
    const { within } = this.options;
    return !within || (start < within.end && end > within.start);
  }

  private add(start: number, end: number, position: Position | null, literal: boolean): void {
    if (end - start > MAX_PATH_LENGTH || this.urlsBefore[end]! > this.urlsBefore[start]!) return;
    this.addPath(start, end, position, literal);
    // `diff --git a/x b/x`, `--- a/x`: git's prefixes, unless the path with them exists (it is longer).
    if (this.gitHeader && /^[ab]\/$/.test(this.text.slice(start, start + 2))) this.addPath(start + 2, end, position, literal);
  }

  private addPath(start: number, pathEnd: number, position: Position | null, literal: boolean): void {
    const end = position?.end ?? pathEnd;
    if (this.paths >= MAX_PATH_CANDIDATES || !this.isWithin(start, end)) return;
    const printed = this.text.slice(start, pathEnd);
    const path = literal || this.options.windows ? printed : printed.replace(/\\(.)/gu, '$1');
    if (!WORD.test(path) && !/^~[/\\]/.test(path)) return;
    const key = `${start} ${end} ${path}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.paths++;
    this.found.push({ start, end, kind: 'path', path, line: position?.line ?? null, column: position?.column ?? null });
  }
}

function isWebUrl(text: string): boolean {
  try {
    return new URL(text).host !== '';
  } catch {
    return false;
  }
}

/**
 * The URLs and possible paths in `text` (a terminal row, joined with the rows it is wrapped over).
 * Paths come in several readings that overlap; `pickLinks` chooses once it is known which exist.
 */
export function findLinkCandidates(text: string, options: LinkTextOptions): LinkCandidate[] {
  return new LinkScanner(text.slice(0, MAX_LINK_TEXT), options).scan();
}

/**
 * The links among `candidates`, in the text's order: URLs, and the paths that exist (`found[i]` is
 * what `candidates[i]` names, null for nothing and for URLs). A folder is a link only when its text
 * has a separator (`src/`, not the word `src`). Of overlapping ones the longest wins, then the one
 * with a position.
 */
export function pickLinks(candidates: LinkCandidate[], found: (PathKind | null)[]): Link[] {
  const links: Link[] = [];
  candidates.forEach((candidate, i) => {
    if (candidate.kind === 'url') {
      links.push(candidate);
      return;
    }
    const kind = found[i] ?? null;
    if (kind === null || (kind === 'folder' && !/[/\\]/.test(candidate.path))) return;
    links.push({ ...candidate, found: kind });
  });
  const hasPosition = (link: Link): number => (link.kind === 'path' && link.line !== null ? 1 : 0);
  links.sort((a, b) => b.end - b.start - (a.end - a.start) || hasPosition(b) - hasPosition(a));
  const picked: Link[] = [];
  for (const link of links) {
    if (picked.every((other) => link.end <= other.start || link.start >= other.end)) picked.push(link);
  }
  return picked.sort((a, b) => a.start - b.start);
}
