// Highlighting by highlight.js: its markup turned into runs of text with a class, so nothing of a
// file is ever taken as HTML. No DOM.
/// <reference path="./highlight-js.d.ts" />
import hljs from 'highlight.js/lib/common';
import cmake from 'highlight.js/lib/languages/cmake';
import dart from 'highlight.js/lib/languages/dart';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import dos from 'highlight.js/lib/languages/dos';
import elixir from 'highlight.js/lib/languages/elixir';
import groovy from 'highlight.js/lib/languages/groovy';
import haskell from 'highlight.js/lib/languages/haskell';
import latex from 'highlight.js/lib/languages/latex';
import nginx from 'highlight.js/lib/languages/nginx';
import powershell from 'highlight.js/lib/languages/powershell';
import protobuf from 'highlight.js/lib/languages/protobuf';
import scala from 'highlight.js/lib/languages/scala';

const MORE_LANGUAGES = { cmake, dart, dockerfile, dos, elixir, groovy, haskell, latex, nginx, powershell, protobuf, scala };
for (const [name, language] of Object.entries(MORE_LANGUAGES)) hljs.registerLanguage(name, language);

/** Larger files stay plain: highlighting works on the whole text at once and stops the page. */
export const MAX_HIGHLIGHT_BYTES = 1024 * 1024;

/**
 * Texts with longer words stay plain too: several grammars look at the rest of a word again from
 * each of its characters, so a word costs the square of its length. The most the squares of a text's
 * words may add up to: one word of 11,585 characters, or 1 MB of words of 128.
 */
export const MAX_WORD_COST = 2 ** 27;

/** A piece of a line in one colour; `start` is a column of the line. */
export interface HighlightRun {
  start: number;
  length: number;
  /** The classes highlight.js gives it, e.g. `hljs-title function_`. */
  className: string;
}

/** Whether the page can highlight a language. */
export function knowsLanguage(language: string): boolean {
  return hljs.getLanguage(language) !== undefined;
}

/** The runs of a text by line. */
export class HighlightedText {
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];
  private readonly classes: string[] = [];
  private readonly lineStarts: number[] = [0];

  constructor(readonly text: string) {
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) this.lineStarts.push(at + 1);
  }

  /** Adds a run after the ones before it, in offsets of the text. */
  add(start: number, end: number, className: string): void {
    const last = this.ends.length - 1;
    if (this.ends[last] === start && this.classes[last] === className) this.ends[last] = end;
    else {
      this.starts.push(start);
      this.ends.push(end);
      this.classes.push(className);
    }
  }

  /** Whether a line (from 0) still has this text at a column: else its runs are of an older text. */
  has(line: number, column: number, text: string): boolean {
    const lineStart = this.lineStarts[line];
    return lineStart !== undefined && this.text.startsWith(text, lineStart + column);
  }

  /** The runs of a line (from 0) between two columns, cut at them. */
  runs(line: number, from = 0, to = Infinity): HighlightRun[] {
    const lineStart = this.lineStarts[line];
    if (lineStart === undefined) return [];
    const start = lineStart + from;
    const end = Math.min(lineStart + to, (this.lineStarts[line + 1] ?? this.text.length + 1) - 1);
    let low = 0;
    let high = this.ends.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.ends[middle]! > start) high = middle;
      else low = middle + 1;
    }
    const runs: HighlightRun[] = [];
    if (end <= start) return runs;
    for (let i = low; i < this.ends.length && this.starts[i]! < end; i++) {
      const first = Math.max(start, this.starts[i]!);
      runs.push({ start: first - lineStart, length: Math.min(end, this.ends[i]!) - first, className: this.classes[i]! });
    }
    return runs;
  }
}

const ENTITIES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'" };

/**
 * Turns highlight.js's markup (`<span class="…">`, `</span>` and five entities) into runs over the
 * text it was made from. The innermost class wins; `language-…` spans, which wrap code of another
 * language, have no colour of their own. Null when the markup does not give the text back.
 */
export function markupRuns(markup: string, text: string): HighlightedText | null {
  const result = new HighlightedText(text);
  const open: string[] = [''];
  const token = /<span class="([^"]*)">|<\/span>|&(?:amp|lt|gt|quot|#x27);|[^<&]+/g;
  let at = 0;
  let read = 0;
  for (let match = token.exec(markup); match; match = token.exec(markup)) {
    if (match.index !== read) return null;
    read = token.lastIndex;
    const [piece, className] = match;
    const current = open[open.length - 1]!;
    if (className !== undefined) open.push(className.startsWith('language-') ? current : className);
    else if (piece === '</span>') {
      if (open.length === 1) return null;
      open.pop();
    } else {
      const plain = piece.startsWith('&') ? ENTITIES[piece]! : piece;
      if (!text.startsWith(plain, at)) return null;
      if (current !== '') result.add(at, at + plain.length, current);
      at += plain.length;
    }
  }
  return at === text.length && read === markup.length ? result : null;
}

/** Whether the words of a text are short enough to highlight it without stopping the page for long. */
function hasShortWords(text: string): boolean {
  const word = /[\w$.-]+/g;
  let cost = 0;
  for (let match = word.exec(text); match && cost <= MAX_WORD_COST; match = word.exec(text)) cost += match[0].length ** 2;
  return cost <= MAX_WORD_COST;
}

/** Highlights a whole text; null when the language is unknown, its words are too long or highlight.js fails. */
export function highlight(text: string, language: string): HighlightedText | null {
  if (!knowsLanguage(language) || !hasShortWords(text)) return null;
  try {
    return markupRuns(hljs.highlight(text, { language, ignoreIllegals: true }).value, text);
  } catch {
    return null;
  }
}

/** Runs work soon, and again after it is asked for at most as often as the work itself takes. */
export class PacedWork {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private notBefore = 0;

  constructor(
    private readonly work: () => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  request(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      const start = this.now();
      this.work();
      const end = this.now();
      this.notBefore = end + (end - start);
    }, Math.max(0, this.notBefore - this.now()));
  }

  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
