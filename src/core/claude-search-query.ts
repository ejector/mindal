// The words of a search in Claude conversations: what was typed as terms, whether a conversation
// has them, and the piece of its text a result shows. Pure; no Node APIs.

/** One word or phrase of a query, as a pattern with the flags `giu` (use it through `find`). */
export type SearchTerm = RegExp;

/** A piece of a message: one line of text and the found words in it, as sorted disjoint `[start, end)` offsets. */
export interface SearchSnippet {
  text: string;
  marks: [number, number][];
}

export interface ConversationMatch<M> {
  /** Whether one message has all the terms. */
  together: boolean;
  /** The message the snippet is from. */
  message: M;
  snippet: SearchSnippet;
}

/** At most this many terms are searched, the first ones: a long pasted text would hold up main with every word of it. */
export const SEARCH_TERMS_MAX = 30;
/** At most this many characters of what was typed are read. */
export const SEARCH_LENGTH_MAX = 1000;
/** About how long a snippet is, in characters (longer only when the found words take up much of it themselves). */
export const SNIPPET_LENGTH = 200;
/** At most this much of a snippet is before the found words, so that they show in a narrow row, … */
export const SNIPPET_LEAD = 50;
/** … and less when they stand apart, so that they end within this much, which a row shows in a wide font too (Linux), … */
export const SNIPPET_SIGHT = 70;
/** … but never limited to less than this. */
export const SNIPPET_LEAD_MIN = 10;
/** At least this much text after the found words is considered (the rest of a word they are in). */
const SNIPPET_TRAIL = 20;
/** Matches are shown in one snippet when they fit in this much text, … */
const GROUP_MAX = SNIPPET_LENGTH - SNIPPET_LEAD - SNIPPET_TRAIL;
/** … or, however long they are themselves, when there is at most about this much other text between them. */
const GROUP_GAP = 50;
/** At most twice this many matches are looked at for the closest ones: single letters match everywhere in a long message. */
export const GROUP_MATCHES_MAX = 10_000;
/** A snippet is cut at a space at most this far from where it would be cut without one, else inside the word. */
const WORD_MAX = 25;
/** How far around the found words the text is read (its whitespace is collapsed before it is cut). */
const CONTEXT = 1000;

/**
 * The terms of what was typed: words split at whitespace, a `"…"` that starts a word is one phrase
 * (an unclosed one runs to the end; a quote inside a word is plain text). Equal terms are kept
 * once. Upper and lower case are the same, and so are `е` and `ё`; whitespace in a phrase matches
 * any whitespace. The text searched must be in NFC, as the terms are. What is past
 * `SEARCH_LENGTH_MAX` characters or `SEARCH_TERMS_MAX` terms is ignored.
 */
export function parseSearch(text: string): SearchTerm[] {
  const terms = new Map<string, SearchTerm>();
  const all = text.normalize('NFC');
  const query = all.slice(0, pairStart(all, SEARCH_LENGTH_MAX));
  for (const [whole, phrase] of query.matchAll(/"([^"]*)"?|\S+/g)) {
    if (terms.size === SEARCH_TERMS_MAX) break;
    const term = collapse(phrase ?? whole).trim();
    const key = term.toLowerCase().replaceAll('ё', 'е');
    if (term === '' || terms.has(key)) continue;
    const source = term
      .replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
      .replace(/[её]/gi, '[её]')
      .replaceAll(' ', '\\s+');
    terms.set(key, new RegExp(source, 'giu'));
  }
  return [...terms.values()];
}

/**
 * A conversation (its messages, oldest first) against the terms: null unless every term occurs in
 * some message. The message shown is the newest one with all the terms, else the newest one with
 * the most of them.
 */
export function matchConversation<M extends { text: string }>(messages: readonly M[], terms: readonly SearchTerm[]): ConversationMatch<M> | null {
  if (terms.length === 0) return null;
  // The first term found nowhere ends it: most conversations lack one of the words.
  if (!terms.every((term) => messages.some((message) => find(term, message.text, 0)))) return null;
  let best: { message: M; found: SearchTerm[] } | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const found = terms.filter((term) => find(term, message.text, 0));
    if (found.length > (best?.found.length ?? 0)) best = { message, found };
    if (found.length === terms.length) break;
  }
  if (!best) return null;
  return { together: best.found.length === terms.length, message: best.message, snippet: snippetOf(best.message.text, best.found) };
}

interface Span {
  start: number;
  end: number;
}

/** The first match of a term at or after `from`; null when there is none. */
function find(term: SearchTerm, text: string, from: number): Span | null {
  term.lastIndex = from;
  const match = term.exec(text);
  return match && { start: match.index, end: match.index + match[0].length };
}

/**
 * The closest matches of as many of the terms as fit in one snippet (the first such place); every
 * term occurs in `text`. After `GROUP_MATCHES_MAX` matches it goes on once, from just before the
 * first place where all the terms have occurred, for as many more; then the best so far is taken.
 */
function closestGroup(text: string, terms: readonly SearchTerm[]): Span {
  // The matches of all the terms are passed in the order of the text: `next` holds each term's match
  // to come, `passed` the latest one passed of each term, the last one first.
  const next = terms.map((term) => find(term, text, 0));
  let passed: (Span & { term: number })[] = [];
  let best = { start: 0, end: 0, count: 0 };
  // No group before this has all the terms.
  const late = Math.max(...next.map((match) => match?.start ?? 0)) - CONTEXT;
  for (let looked = 0; looked < 2 * GROUP_MATCHES_MAX; looked++) {
    if (looked === GROUP_MATCHES_MAX) {
      next.forEach((match, k) => {
        if (match && match.start < late) next[k] = find(terms[k]!, text, late);
      });
    }
    let i = -1;
    next.forEach((match, k) => {
      if (match && (i < 0 || match.start < next[i]!.start)) i = k;
    });
    if (i < 0) return best;
    const match = next[i]!;
    passed = [{ ...match, term: i }, ...passed.filter((span) => span.term !== i)];
    next[i] = find(terms[i]!, text, match.end);
    // As many of them as fit, from this match back.
    let group = { ...match, count: 0, letters: 0 };
    let end = match.end;
    let letters = 0;
    passed.forEach((span, k) => {
      end = Math.max(end, span.end);
      letters += span.end - span.start;
      if (end - span.start <= Math.max(GROUP_MAX, letters + GROUP_GAP)) group = { start: span.start, end, count: k + 1, letters };
    });
    const size = group.end - group.start;
    if (group.count > best.count || (group.count === best.count && size < best.end - best.start)) best = group;
    // All of them side by side: no later place is closer.
    if (group.count === terms.length && size < group.letters + group.count) return best;
  }
  return best;
}

function snippetOf(text: string, terms: readonly SearchTerm[]): SearchSnippet {
  const group = closestGroup(text, terms);
  const from = pairStart(text, Math.max(0, group.start - CONTEXT));
  const to = pairStart(text, Math.min(text.length, group.end + CONTEXT));
  const found = collapse(text.slice(group.start, group.end));
  const lead = Math.min(SNIPPET_LEAD, Math.max(SNIPPET_LEAD_MIN, SNIPPET_SIGHT - found.length));
  const before = cutBefore(collapse(text.slice(from, group.start)), lead, /\S/.test(text.slice(0, from)));
  const room = Math.max(SNIPPET_TRAIL, SNIPPET_LENGTH - before.text.length - found.length);
  const after = cutAfter(collapse(text.slice(group.end, to)), room, /\S/.test(text.slice(to)));
  const piece = before.text + found + after.text;
  // The marks are looked for before the `…` are added: a term may be `…` itself.
  const shift = before.cut ? 1 : 0;
  return {
    text: (before.cut ? '…' : '') + piece + (after.cut ? '…' : ''),
    marks: marksIn(piece, terms).map(([start, end]) => [start + shift, end + shift]),
  };
}

/**
 * The end of the text before the found words, at most `room` characters, from the start of a word
 * where one is near; `more`: text precedes it.
 */
function cutBefore(text: string, room: number, more: boolean): { text: string; cut: boolean } {
  let at = Math.max(0, text.length - room);
  if (at > 0 ? text[at - 1] !== ' ' : more) {
    const space = text.indexOf(' ', at);
    at = space < 0 || space - at > WORD_MAX ? pairStart(text, at) : space + 1;
  }
  const kept = text.slice(at).trimStart();
  return { text: kept, cut: more || text.slice(0, at).trim() !== '' };
}

/** The beginning of the text after the found words, to the end of a word where one is near; `more`: text follows it. */
function cutAfter(text: string, room: number, more: boolean): { text: string; cut: boolean } {
  let at = Math.min(room, text.length);
  if (at < text.length ? text[at] !== ' ' : more) {
    const space = text.lastIndexOf(' ', at - 1);
    at = space < 0 || at - space > WORD_MAX ? pairStart(text, at) : space;
  }
  const kept = text.slice(0, at).trimEnd();
  return { text: kept, cut: more || text.slice(at).trim() !== '' };
}

/** Where the terms occur in `text`, overlapping and touching matches as one. */
function marksIn(text: string, terms: readonly SearchTerm[]): [number, number][] {
  const spans: Span[] = [];
  for (const term of terms) {
    for (let match = find(term, text, 0); match; match = find(term, text, match.end)) spans.push(match);
  }
  const marks: [number, number][] = [];
  for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
    const last = marks.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else marks.push([start, end]);
  }
  return marks;
}

/** Every run of whitespace as one space. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/** `at`, or the character before it when `at` is in the middle of a surrogate pair. */
function pairStart(text: string, at: number): number {
  return /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(at - 1, at + 1)) ? at - 1 : at;
}
