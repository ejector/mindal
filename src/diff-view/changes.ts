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
