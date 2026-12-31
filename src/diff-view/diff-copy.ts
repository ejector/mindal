// The text between two places of a diff: the code alone, without line numbers and without `+` and
// `-`, taken from the parsed files, as the page draws only the rows in view. No DOM.
import { firstLines, type LinePlace, type Side } from './changes';
import type { DiffFile } from './diff-files';

/** A place in the text: `column` counts UTF-16 units; in line 0, the file's header, it counts in the path. */
export interface TextPlace extends LinePlace {
  readonly column: number;
}

/** Rows of a file that follow each other and are of one kind; a side that has none of these lines has the number 0. */
interface Run {
  /** The row of its first line; row 0 is the file's header. */
  readonly row: number;
  readonly count: number;
  readonly oldLine: number;
  readonly newLine: number;
  /** The lines are here from `at` on, with their ends. */
  readonly lines: readonly string[];
  readonly at: number;
}

/** A place as a row of its file. */
export interface RowPlace {
  readonly row: number;
  readonly column: number;
}

/**
 * The text between two places, in whichever order they are given. `side` is the side a selection in
 * two columns stays on, and both places are on it; null is one column, with removed and added lines
 * in the order they show in. Each file after the first begins with an empty line and its path.
 */
export function copiedText(files: readonly DiffFile[], one: TextPlace, other: TextPlace, side: Side | null = null): string {
  const [first, last] = comparePlaces(files, one, other, side) <= 0 ? [one, other] : [other, one];
  const parts: string[] = [];
  for (let index = first.file; index <= last.file; index++) {
    const file = files[index];
    if (!file) continue;
    const from = index === first.file ? rowPlace(file, first, side) : { row: 0, column: 0 };
    const to = index === last.file ? rowPlace(file, last, side) : { row: Infinity, column: Infinity };
    const lines = from.row === 0 ? [file.path] : [];
    for (const { row, count, lines: all, at } of runsOf(file, side)) {
      for (let i = Math.max(0, from.row - row); i < count && row + i <= to.row; i++) lines.push(lineText(all[at + i]));
    }
    lines[lines.length - 1] = lines.at(-1)!.slice(0, to.column);
    lines[0] = lines[0]!.slice(from.column);
    parts.push(lines.join('\n'));
  }
  return parts.join('\n\n');
}

/** Whether a place comes before another one (negative), is the same (0) or comes after it. */
export function comparePlaces(files: readonly DiffFile[], one: TextPlace, other: TextPlace, side: Side | null): number {
  const file = files[one.file];
  if (one.file !== other.file || !file) return one.file - other.file;
  const [a, b] = [rowPlace(file, one, side), rowPlace(file, other, side)];
  return a.row - b.row || (a.column === b.column ? 0 : a.column - b.column);
}

/** Where a place is among its file's rows; for a line the diff does not have, the start of the next one it has. */
export function rowPlace(file: DiffFile, { side: of, line, column }: TextPlace, side: Side | null): RowPlace {
  if (line === 0) return { row: 0, column };
  const runs = runsOf(file, side);
  for (const run of runs) {
    const first = numberOn(run, of);
    if (first === 0 || line >= first + run.count) continue;
    return line < first ? { row: run.row, column: 0 } : { row: run.row + line - first, column };
  }
  const last = runs.at(-1);
  return { row: last ? last.row + last.count - 1 : 0, column: Infinity };
}

/** The text of a place's line, empty for one that the diff does not have. */
export function lineOf(file: DiffFile, { side, line }: LinePlace): string {
  const run = runsOf(file, null).find((each) => numberOn(each, side) > 0 && line >= numberOn(each, side) && line < numberOn(each, side) + each.count);
  return run ? lineText(run.lines[run.at + line - numberOn(run, side)]) : '';
}

/** The diff's first place and its last one; the first file's path is not between them when it has lines. */
export function wholeDiff(files: readonly DiffFile[]): [first: TextPlace, last: TextPlace] {
  const place = (index: number, run: Run | undefined, atEnd: boolean): TextPlace => {
    const column = atEnd ? Infinity : 0;
    if (!run) return { file: index, side: 'additions', line: 0, column };
    const side = run.newLine > 0 ? 'additions' : 'deletions';
    return { file: index, side, line: numberOn(run, side) + (atEnd ? run.count - 1 : 0), column };
  };
  const end = files.length - 1;
  return [place(0, runsOf(files[0]!, null)[0], false), place(end, runsOf(files[end]!, null).at(-1), true)];
}

/** What a double click at a character selects: the name or number it is in, else the spaces or the signs around it. */
export function wordAt(text: string, index: number): [from: number, to: number] {
  // Past the end of a line of megabytes the words need not be gone through.
  if (index >= text.length) return [text.length, text.length];
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_]+|\s+|[^\p{L}\p{M}\p{N}_\s]+/gu)) {
    const end = match.index + match[0].length;
    if (index < end) return [match.index, end];
  }
  return [text.length, text.length];
}

const known = new WeakMap<DiffFile, Map<Side | null, Run[]>>();

/** The file's rows below its header, on one side or on both. */
function runsOf(file: DiffFile, side: Side | null): readonly Run[] {
  let sides = known.get(file);
  if (!sides) known.set(file, (sides = new Map()));
  let runs = sides.get(side);
  if (!runs) sides.set(side, (runs = readRuns(file, side)));
  return runs;
}

function readRuns({ diff }: DiffFile, side: Side | null): Run[] {
  const runs: Run[] = [];
  let row = 1;
  const add = (count: number, oldLine: number, newLine: number, lines: readonly string[], at: number): void => {
    if (count === 0) return;
    runs.push({ row, count, oldLine, newLine, lines, at });
    row += count;
  };
  for (const hunk of diff.hunks) {
    let { oldLine, newLine } = firstLines(hunk);
    for (const content of hunk.hunkContent) {
      if (content.type === 'context') {
        // An unchanged line stands on both sides and is one row.
        add(content.lines, oldLine, newLine, diff.additionLines, content.additionLineIndex);
        oldLine += content.lines;
        newLine += content.lines;
        continue;
      }
      if (side !== 'additions') add(content.deletions, oldLine, 0, diff.deletionLines, content.deletionLineIndex);
      if (side !== 'deletions') add(content.additions, 0, newLine, diff.additionLines, content.additionLineIndex);
      oldLine += content.deletions;
      newLine += content.additions;
    }
  }
  return runs;
}

function numberOn({ oldLine, newLine }: Run, side: Side): number {
  return side === 'deletions' ? oldLine : newLine;
}

/** A line without its end. */
function lineText(line = ''): string {
  return line.replace(/\r?\n$/, '');
}
