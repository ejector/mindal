// The changes of a diff, one for each run of changed lines, and the steps between them. No DOM.
import type { DiffFile } from './diff-files';

/** The old file's lines or the new file's, as the library names them. */
export type Side = 'deletions' | 'additions';

/** A line of the diff; line 0 is the file's header. */
export interface LinePlace {
  /** The file's index in the diff. */
  readonly file: number;
  readonly side: Side;
  readonly line: number;
}

/** A run of changed lines: how many of each file and where they start (for none: the line they would stand before). */
export interface Change {
  readonly file: number;
  /** The side of its first line as the page shows it. */
  readonly side: Side;
  readonly oldLine: number;
  readonly removed: number;
  readonly newLine: number;
  readonly added: number;
}

/** The changes in the diff's order, without those of collapsed files (by id). */
export function changesOf(files: readonly DiffFile[], collapsed: ReadonlySet<string> = new Set()): Change[] {
  const changes: Change[] = [];
  files.forEach(({ id, diff }, file) => {
    if (collapsed.has(id)) return;
    for (const hunk of diff.hunks) {
      let { oldLine, newLine } = firstLines(hunk);
      let run: { -readonly [K in keyof Change]: Change[K] } | null = null;
      for (const content of hunk.hunkContent) {
        if (content.type === 'context') {
          run = null;
          oldLine += content.lines;
          newLine += content.lines;
          continue;
        }
        // The library may split one run into several parts, to pair similar lines; added ones may come
        // first then.
        if (!run) changes.push((run = { file, side: content.deletions > 0 ? 'deletions' : 'additions', oldLine, removed: 0, newLine, added: 0 }));
        run.removed += content.deletions;
        run.added += content.additions;
        oldLine += content.deletions;
        newLine += content.additions;
      }
    }
  });
  return changes;
}

/** The numbers of a hunk's first lines. A side without lines in the hunk names the line before it. */
export function firstLines(hunk: DiffFile['diff']['hunks'][number]): { oldLine: number; newLine: number } {
  return {
    oldLine: hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0),
    newLine: hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0),
  };
}

/** The line a change starts at. */
export function startOf({ file, side, oldLine, newLine }: Change): LinePlace {
  return { file, side, line: side === 'deletions' ? oldLine : newLine };
}

/** Whether a change starts before the place (negative), at it (0) or after it. */
function compare(change: Change, place: LinePlace): number {
  if (change.file !== place.file) return change.file - place.file;
  const start = startOf(change);
  if (start.side === place.side) return start.line - place.line;
  // The other side's line at the change's start is the one the change stands before.
  return (place.side === 'deletions' ? change.oldLine : change.newLine) > place.line ? 1 : -1;
}

/** How many of the changes start at the place or before it: the number of the change the place is in or after. */
export function changesUpTo(changes: readonly Change[], place: LinePlace): number {
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (compare(changes[middle]!, place) <= 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The next change that starts after the place (`1`), or the last one that starts before it (`-1`); null at the diff's ends. */
export function stepFrom(changes: readonly Change[], place: LinePlace, step: 1 | -1): Change | null {
  const upTo = changesUpTo(changes, place);
  if (step === 1) return changes[upTo] ?? null;
  const last = changes[upTo - 1];
  return (last && compare(last, place) === 0 ? changes[upTo - 2] : last) ?? null;
}

/** The line of a file nearest to one that it may no longer have: the next one of that side, else the last. Null for a file without lines. */
export function nearestLine({ diff }: DiffFile, side: Side, line: number): Pick<LinePlace, 'side' | 'line'> | null {
  let last: Pick<LinePlace, 'side' | 'line'> | null = null;
  for (const hunk of diff.hunks) {
    const [start, count] = side === 'deletions' ? [hunk.deletionStart, hunk.deletionCount] : [hunk.additionStart, hunk.additionCount];
    if (count === 0) continue;
    if (line < start + count) return { side, line: Math.max(line, start) };
    last = { side, line: start + count - 1 };
  }
  // The file has no line on that side now: it is new or deleted.
  const [first] = diff.hunks;
  return last ?? (first ? { side: side === 'deletions' ? 'additions' : 'deletions', line: side === 'deletions' ? first.additionStart : first.deletionStart } : null);
}

/** The diff's start: before every change. */
export const DIFF_START: LinePlace = { file: 0, side: 'additions', line: 0 };

/** The diff's end: after every change. */
export function diffEnd(files: readonly DiffFile[]): LinePlace {
  return { file: files.length - 1, side: 'additions', line: Infinity };
}

/**
 * Where a reader goes whose file (`gone`, an index in `before`) another diff no longer has: to the
 * next file that is left, else behind the last one that is left before it; to the start when none is.
 */
export function placeWithoutFile(before: readonly DiffFile[], gone: number, files: readonly DiffFile[]): LinePlace {
  const indexes = new Map(files.map(({ id }, index) => [id, index]));
  const left = (each: DiffFile): boolean => indexes.has(each.id);
  const next = before.slice(gone + 1).find(left);
  const previous = before.slice(0, gone).findLast(left);
  const file = next ? indexes.get(next.id)! : previous ? indexes.get(previous.id)! + 1 : 0;
  return file < files.length ? { file, side: 'additions', line: 0 } : diffEnd(files);
}

/**
 * Where the view is, by the diff and not by its height: a line or a file's start that far below the
 * view's top, or a height (these are the library's anchors), or a file's end at the view's bottom.
 */
export type ViewPlace =
  | { type: 'line'; id: string; lineNumber: number; side: Side | undefined; viewportOffset: number }
  | { type: 'item'; id: string; viewportOffset: number }
  | { type: 'position'; position: number }
  | { type: 'end'; id: string };

/** The view's place in another diff: the nearest line that its file still has, without the file as `placeWithoutFile` says. */
export function placeInNext(place: ViewPlace, before: readonly DiffFile[], files: readonly DiffFile[]): ViewPlace {
  if (place.type === 'position') return place;
  const same = files.find(({ id }) => id === place.id);
  if (same) {
    const near = place.type === 'line' ? nearestLine(same, place.side ?? 'additions', place.lineNumber) : null;
    return near && place.type === 'line' ? { ...place, side: near.side, lineNumber: near.line } : place;
  }
  const gone = before.findIndex(({ id }) => id === place.id);
  const { file, line } = placeWithoutFile(before, gone, files);
  if (file === 0 && line === 0) return { type: 'position', position: 0 };
  const { id } = files[file]!;
  return line === 0 ? { type: 'item', id, viewportOffset: 0 } : { type: 'end', id };
}

/**
 * How far below the view's top the reader's place is when the view is scrolled to `top`: nothing,
 * but over the last screen of the way to `furthest` it runs on to the view's bottom, as the changes
 * there can come no higher. On a shorter way it runs all the way.
 */
export function placeBelowTop(top: number, furthest: number, height: number): number {
  const from = Math.max(0, furthest - height);
  return top <= from ? 0 : Math.min(1, (top - from) / (furthest - from)) * height;
}

/** The reader's way through the changes: which one they are at, and the steps from there. */
export class ChangeSteps {
  private files: readonly DiffFile[] = [];
  private changes: readonly Change[] = [];
  private place = DIFF_START;

  /**
   * Takes a new diff, or the same one with other files collapsed. The reader stays in the file they
   * are in, or goes on from where it was (`placeWithoutFile`).
   */
  show(files: readonly DiffFile[], collapsed: ReadonlySet<string>): void {
    const id = this.files[this.place.file]?.id;
    if (id !== undefined && files !== this.files) {
      const file = files.findIndex((candidate) => candidate.id === id);
      this.place = file === -1 ? placeWithoutFile(this.files, this.place.file, files) : { ...this.place, file };
    }
    this.files = files;
    this.changes = changesOf(files, collapsed);
  }

  /** The reader went to a place by other ways than a step. */
  moved(place: LinePlace): void {
    this.place = place;
  }

  /** Goes to the next change (`1`) or the previous one (`-1`); null when there is none. */
  step(by: 1 | -1): Change | null {
    const change = this.next(by);
    if (change) this.place = startOf(change);
    return change;
  }

  next(by: 1 | -1): Change | null {
    return stepFrom(this.changes, this.place, by);
  }

  get count(): number {
    return this.changes.length;
  }

  /** The number of the change the reader is in or after, from 1; 0 before the first. */
  get number(): number {
    return changesUpTo(this.changes, this.place);
  }
}
