// The state of the search in Claude conversations (`claude-search-view.ts` draws it): the words,
// the number of the search main runs for them, the rows main sent, the active row and the status
// text. No DOM.
import { parseSearch } from '../core/claude-search-query';
import type { ClaudeSearchRow } from '../core/types';
import type { ClaudeSearchMessage } from '../preload/messages';

/** With no words typed: what is searched. */
export const SEARCH_HINT = 'Searches what you and Claude wrote, in every project';

/** What main is asked (`app.searchClaude`); an empty query only ends the search under way. */
export interface SearchRequest {
  search: number;
  query: string;
}

export class ClaudeSearchModel {
  query = '';
  rows: readonly ClaudeSearchRow[] = [];
  /** The rows (or none) are an older query's: shown dimmed until the first update of the new one, never opened. */
  stale = false;
  status = SEARCH_HINT;
  /** The latest search's number: messages with any other are ignored. */
  private search = 0;
  /** The active row's conversation; null: the first row. */
  private followed: string | null = null;
  private index = 0;

  /** The active row's place in `rows`, or null without rows. */
  get active(): number | null {
    return this.rows.length === 0 ? null : this.index;
  }

  /** The active row's conversation, or null without rows. */
  get activeId(): string | null {
    return this.rows[this.index]?.id ?? null;
  }

  /** The conversation Enter opens: none while the rows are an older query's. */
  get openable(): string | null {
    return this.stale ? null : this.activeId;
  }

  /**
   * New words, or the same ones searched anew: gives what to ask main. The rows and the status
   * stay until the new search's first update; without words to search the hint shows at once.
   */
  type(query: string): SearchRequest {
    this.query = query;
    this.search++;
    if (parseSearch(query).length === 0) {
      this.stale = false;
      this.show([]);
      this.status = SEARCH_HINT;
      return { search: this.search, query: '' };
    }
    this.stale = true;
    return { search: this.search, query };
  }

  /** The search closed: its late messages are ignored, main is asked to end it. */
  stop(): SearchRequest {
    this.search++;
    this.stale = true;
    return { search: this.search, query: '' };
  }

  /** Takes a message from main; false when it is not the latest search's. */
  receive(message: ClaudeSearchMessage): boolean {
    if (message.search !== this.search) return false;
    // The active row of an older query's rows says nothing about the new ones.
    if (this.stale) this.followed = null;
    this.stale = false;
    if ('failed' in message) {
      this.show([]);
      this.status = 'Searching failed';
      return true;
    }
    this.show(message.rows);
    this.status = statusText(message);
    return true;
  }

  /** Moves the active row by `step` rows, wrapping around. */
  move(step: number): void {
    const count = this.rows.length;
    if (count > 0) this.moveTo((((this.index + step) % count) + count) % count);
  }

  /** Moves the active row by `rows` rows (a page), stopping at the first and the last one. */
  page(rows: number): void {
    if (this.rows.length > 0) this.moveTo(Math.min(Math.max(this.index + rows, 0), this.rows.length - 1));
  }

  private moveTo(index: number): void {
    if (this.stale) return;
    this.index = index;
    this.followed = this.rows[index]?.id ?? null;
  }

  /** The active row stays on its conversation; when that one is gone, at its place in the list. */
  private show(rows: readonly ClaudeSearchRow[]): void {
    this.rows = rows;
    if (this.followed === null || rows.length === 0) {
      this.followed = null;
      this.index = 0;
      return;
    }
    const at = rows.findIndex((row) => row.id === this.followed);
    this.index = at >= 0 ? at : Math.min(this.index, rows.length - 1);
    this.followed = rows[this.index]!.id;
  }
}

function statusText({ rows, found, read, total, done }: Extract<ClaudeSearchMessage, { done: boolean }>): string {
  // `total` is 0 until the conversations are listed.
  if (!done) return total === 0 ? 'Searching…' : `Searching… ${read} of ${total}`;
  if (total === 0) return 'No Claude conversations on this computer';
  if (found === 0) return 'No conversations found';
  if (found > rows.length) return `Showing ${rows.length} of ${found} conversations`;
  return found === 1 ? '1 conversation' : `${found} conversations`;
}
