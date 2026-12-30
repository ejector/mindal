// The text page's search as the reader sees it: which match is the current one, where typing, a
// step and a changed file take it, and what the count says. `TextSearch` finds the matches. No DOM.
import type { TextPlace, TextRows } from './text-rows';
import { TextSearch, type TextMatch } from './text-search';

/** Where a search starts: a place, the first match at or after it; or the text's end, the last one. */
export type SearchOrigin = 'end' | TextPlace;

export interface TextFinderOptions {
  /** The rows held now. */
  rows(): TextRows;
  /** Where the view is: a search that begins now starts there. */
  origin(): SearchOrigin;
  /** Has the view show the current match. */
  show(match: TextMatch): void;
  /** The matches, the current one or the count changed. */
  changed(): void;
  pause?(): Promise<void>;
  maxMatches?: number;
}

/** A match that is still to be found. */
interface Wanted {
  from: SearchOrigin;
  /** The first match at or after `from`, or the last one before it; both go round the text's ends. */
  to: 'next' | 'previous';
  /** `kept` is the match that was the current one before: the view does not go to it. */
  why: 'typed' | 'step' | 'kept';
}

function samePlace(a: TextPlace, b: TextPlace): boolean {
  return a.line === b.line && a.column === b.column;
}

export class TextFinder {
  private readonly search: TextSearch;
  private text = '';
  /** Where the search began: more letters look from there again. Null once the reader went elsewhere. */
  private from: SearchOrigin | null = null;
  private match: TextMatch | null = null;
  private wanted: Wanted | null = null;
  /** The match the search was closed at, and whether the reader went elsewhere since; null while it is open. */
  private left: { match: TextMatch; away: boolean } | null = null;

  constructor(private readonly options: TextFinderOptions) {
    const { rows, pause, maxMatches } = options;
    this.search = new TextSearch({
      rows,
      changed: () => this.found(),
      ...(pause && { pause }),
      ...(maxMatches !== undefined && { maxMatches }),
    });
  }

  get query(): string {
    return this.text;
  }

  /** The current match, null without one. */
  get current(): TextMatch | null {
    return this.match;
  }

  /** Searches what was typed and goes to its first match from where the search began. */
  type(query: string, from?: TextPlace): void {
    if (from) this.from = from;
    this.from ??= this.options.origin();
    this.begin(query, { from: this.from, to: 'next', why: 'typed' });
  }

  /** Marks and counts the matches of a query and stays where the view is; the match at `at` is the current one. */
  mark(query: string, at: TextPlace | null = null): void {
    this.from = at;
    this.begin(query, at && { from: at, to: 'next', why: 'kept' });
  }

  /**
   * Begins the search as its field opens, with a step when `to` says so; returns the query. The
   * text selected by hand is searched from its place. Else the last query, `query`, is marked and
   * the view stays; the match that the search was closed at, still selected, is the current one
   * again unless the reader went elsewhere.
   */
  open(query: string, selected: { text: string; from: TextPlace } | null, to?: 'next' | 'previous'): string {
    const { left } = this;
    const isLeft = left !== null && selected !== null && samePlace(selected.from, left.match) && selected.text.length === left.match.length;
    if (selected && !isLeft) {
      query = selected.text;
      if (to) this.mark(query, selected.from);
      else this.type(query, selected.from);
    } else this.mark(query, isLeft && !left.away ? left.match : null);
    if (to) this.step(to);
    return query;
  }

  /** Ends the search: nothing is marked. Returns the match it was at. */
  close(): TextMatch | null {
    const { match } = this;
    this.mark('');
    this.left = match && { match, away: false };
    return match;
  }

  private begin(query: string, wanted: Wanted | null): void {
    this.text = query;
    this.match = null;
    this.left = null;
    this.wanted = query === '' ? null : wanted;
    void this.search.start(query);
  }

  /** Goes to the match after or before the current one, else after or before where the view is. */
  step(to: 'next' | 'previous'): void {
    const { wanted } = this;
    if (this.text === '' || (wanted && wanted.why !== 'kept')) return;
    // A kept match that is still to be found is stepped from all the same.
    const current = this.match ?? wanted?.from ?? null;
    let from = current ?? this.from ?? this.options.origin();
    if (current && current !== 'end' && to === 'next') from = { line: current.line, column: current.column + 1 };
    this.wanted = { from, to, why: 'step' };
    this.found();
  }

  /** The reader went to another place: what is typed next is looked for from there. */
  moved(): void {
    this.from = null;
    if (this.left) this.left.away = true;
  }

  /** Text was appended or dropped. */
  grown(): void {
    void this.search.grown();
  }

  /**
   * Other text is held, in which a line's index grew by `shift`: the query stays, and its match near
   * the same place. Places in lines that the new text does not reach back to are forgotten, all of
   * them when `shift` is null: it is another part of the file.
   */
  replaced(shift: number | null): void {
    const { firstLine } = this.options.rows();
    const shifted = (place: TextPlace): TextPlace | null => {
      const line = place.line + (shift ?? 0);
      return shift === null || line < firstLine ? null : { line, column: place.column };
    };
    const { match, wanted, left } = this;
    if (this.from && this.from !== 'end') this.from = shifted(this.from);
    if (match || (wanted && wanted.from !== 'end')) {
      const from = shifted(match ?? (wanted!.from as TextPlace));
      this.wanted = from && (match ? { from, to: 'next', why: 'kept' } : { ...wanted!, from });
    }
    this.match = null;
    const place = left && shifted(left.match);
    this.left = place && { match: { ...left!.match, ...place }, away: left!.away };
    void this.search.restart();
  }

  /** The matches in a piece of a line, those that only reach into it too. */
  matchesIn(line: number, from: number, to: number): TextMatch[] {
    const found: TextMatch[] = [];
    let index = this.search.indexFrom({ line, column: from });
    if (index > 0) {
      const before = this.search.match(index - 1);
      if (before.line === line && before.column + before.length > from) index--;
    }
    for (; index < this.search.count; index++) {
      const match = this.search.match(index);
      if (match.line !== line || match.column >= to) break;
      found.push(match);
    }
    return found;
  }

  /** What the field says: `3 of 120`, and that only a part of the file is searched. */
  status(inPart: boolean): string {
    const { count, more, searching } = this.search;
    if (this.text === '' || (count === 0 && searching)) return '';
    const where = inPart ? ' in this part' : '';
    if (count === 0) return `No matches${where}`;
    const all = count.toLocaleString('en-US') + (more ? '+' : '');
    if (this.match) return `${(this.search.indexFrom(this.match) + 1).toLocaleString('en-US')} of ${all}${where}`;
    return `${all} ${count === 1 ? 'match' : 'matches'}${where}`;
  }

  /** The matches changed, or one is wanted. */
  private found(): void {
    const { match, search } = this;
    if (match) {
      const index = search.indexFrom(match);
      if (index >= search.count || !samePlace(search.match(index), match)) this.match = null;
    }
    const { wanted } = this;
    const index = wanted && this.pick(wanted);
    if (wanted && index !== undefined) {
      this.wanted = null;
      if (index !== null) {
        this.match = search.match(index!);
        if (wanted.why === 'step') this.from = this.match;
        if (wanted.why !== 'kept') this.options.show(this.match);
      }
    }
    this.options.changed();
  }

  /** The index of a wanted match; null when there is none, undefined while it may still be found. */
  private pick({ from, to, why }: Wanted): number | null | undefined {
    const { count, more, searching } = this.search;
    if (count === 0) return searching ? undefined : null;
    const index = from === 'end' ? count : this.search.indexFrom(from);
    if (to === 'next' && index < count) return index;
    if (to === 'previous' && index > 0 && index < count) return index - 1;
    // What is wanted lies behind the last match found so far, or on the text's other side.
    if (searching) return undefined;
    // Past the most matches kept nothing is known: a step goes round, what is typed moves nothing.
    if (more && why !== 'step' && index === count) return null;
    if (from === 'end' || to === 'previous') return count - 1;
    return 0;
  }
}
