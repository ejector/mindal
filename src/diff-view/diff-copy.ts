// The text between two places of a diff: the code alone, without line numbers and without `+` and
// `-`, taken from the parsed files, as the page draws only the rows in view. No DOM.
import { firstLines, type LinePlace, type Side } from './changes';
import type { DiffFile } from './diff-files';

/** A place in the text: `column` counts UTF-16 units; in line 0, the file's header, it counts in the path. */
export interface TextPlace extends LinePlace {
  readonly column: number;
}

/** A row of a file as the page shows it; a side without this line has the number 0. */
interface Row {
  readonly oldLine: number;
  readonly newLine: number;
  readonly text: string;
}

/**
 * The text between two places, in whichever order they are given. `side` is the side a selection in
 * two columns stays on, and both places are on it; null is one column, with removed and added lines
 * in the order they show in. Each file after the first begins with an empty line and its path.
 */
export function copiedText(files: readonly DiffFile[], one: TextPlace, other: TextPlace, side: Side | null = null): string {
  const [first, last] = one.file <= other.file ? [one, other] : [other, one];
  const parts: string[] = [];
  for (let index = first.file; index <= last.file; index++) {
    const file = files[index];
    if (!file) continue;
    const rows = rowsOf(file, side);
    let from = index === first.file ? positionOf(rows, first) : { row: 0, column: 0 };
    let to = index === last.file ? positionOf(rows, last) : { row: rows.length - 1, column: Infinity };
    if (from.row > to.row || (from.row === to.row && from.column > to.column)) [from, to] = [to, from];
    const lines = rows.slice(from.row, to.row + 1).map((row) => row.text);
    lines[lines.length - 1] = lines.at(-1)!.slice(0, to.column);
    lines[0] = lines[0]!.slice(from.column);
    parts.push(lines.join('\n'));
  }
  return parts.join('\n\n');
}

/** The file's rows, its header first. */
function rowsOf({ path, diff }: DiffFile, side: Side | null): Row[] {
  const rows: Row[] = [{ oldLine: 0, newLine: 0, text: path }];
  for (const hunk of diff.hunks) {
    let { oldLine, newLine } = firstLines(hunk);
    for (const content of hunk.hunkContent) {
      const unchanged = content.type === 'context';
      // An unchanged line stands on both sides and is one row.
      if (!unchanged && side !== 'additions') {
        for (let i = 0; i < content.deletions; i++) rows.push({ oldLine: oldLine + i, newLine: 0, text: lineText(diff.deletionLines[content.deletionLineIndex + i]) });
      }
      if (unchanged || side !== 'deletions') {
        const count = unchanged ? content.lines : content.additions;
        for (let i = 0; i < count; i++) {
          rows.push({ oldLine: unchanged ? oldLine + i : 0, newLine: newLine + i, text: lineText(diff.additionLines[content.additionLineIndex + i]) });
        }
      }
      oldLine += unchanged ? content.lines : content.deletions;
      newLine += unchanged ? content.lines : content.additions;
    }
  }
  return rows;
}

/** A line without its end. */
function lineText(line = ''): string {
  return line.replace(/\r?\n$/, '');
}

/** Where a place is among the rows; for a line the diff does not have, the start of the next one it has. */
function positionOf(rows: readonly Row[], { side, line, column }: TextPlace): { row: number; column: number } {
  const number = (row: Row) => (side === 'deletions' ? row.oldLine : row.newLine);
  if (line === 0) return { row: 0, column };
  const row = rows.findIndex((candidate) => number(candidate) >= line);
  if (row === -1) return { row: rows.length - 1, column: Infinity };
  return { row, column: number(rows[row]!) === line ? column : 0 };
}
