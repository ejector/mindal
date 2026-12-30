// A diff as text: which of its lines are the changed files' own and which are git's, git's
// colouring taken out, and why a text is no diff the page can show. The CLI and the core import it:
// no DOM, no Node APIs, no library.

/** What a line of a diff is: a hunk's `@@` line, a line inside a hunk, or anything around the hunks. */
export type DiffLineKind = 'outside' | 'hunk' | 'body';

const HUNK = /@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/y;

/**
 * Goes through the lines of a diff. A hunk's `@@` line says how many lines it has, so a line inside
 * a hunk is never taken for a header, whatever its text looks like. `end` is the place of the
 * line's `\n`, or the text's length.
 */
export function walkDiff(text: string, visit: (start: number, end: number, kind: DiffLineKind) => void): void {
  // The lines still to come in this hunk, of the old and of the new file.
  let oldLines = 0;
  let newLines = 0;
  let inHunk = false;
  for (let start = 0; start < text.length; ) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    let kind: DiffLineKind = 'outside';
    if (inHunk) {
      const first = text[start];
      if (first === '\\') kind = 'body';
      else if (oldLines > 0 || newLines > 0) {
        const removed = first === '-';
        const added = first === '+';
        // An empty line is an unchanged one under git's `diff.suppressBlankEmpty`.
        const unchanged = first === ' ' || isBlank(text, start, end);
        if (removed || added || unchanged) kind = 'body';
        if (removed || unchanged) oldLines--;
        if (added || unchanged) newLines--;
      }
    }
    if (kind === 'outside') {
      HUNK.lastIndex = start;
      const hunk = HUNK.exec(text);
      inHunk = hunk !== null;
      if (hunk) {
        kind = 'hunk';
        oldLines = Number(hunk[1] ?? 1);
        newLines = Number(hunk[2] ?? 1);
      }
    }
    visit(start, end, kind);
    start = end + 1;
  }
}

/** Whether a line is empty, but for a `\r`. */
export function isBlank(text: string, start: number, end: number): boolean {
  return end === start || (end === start + 1 && text[start] === '\r');
}

const PLAIN_FILE = /--- [^\n]*\n\+\+\+ [^\n]*\n@@ -\d/y;

/** Whether a file's part of a diff that git did not make (`diff -u`) starts at this line. */
export function plainFileAt(text: string, start: number): boolean {
  PLAIN_FILE.lastIndex = start;
  return PLAIN_FILE.test(text);
}

/** A colour code before a header, a hunk's `@@` or a changed line: in a plain diff no such line begins with one. */
const COLOURED_BY_GIT = /(?:^|\n)(?:\x1b\[[0-9;]*m)+(?:diff --|@@|[-+])/;

/**
 * The diff without git's own colouring, a byte order mark and the `\r` of header lines that end in
 * CRLF. Colour codes and `\r` in the lines of changed files are a part of the change and stay,
 * unless git coloured the diff.
 */
export function plainDiff(text: string): string {
  let plain = text.startsWith('\ufeff') ? text.slice(1) : text;
  if (COLOURED_BY_GIT.test(plain)) plain = plain.replace(/\x1b\[[0-9;]*[mK]/g, '');
  if (!plain.includes('\r\n')) return plain;
  const parts: string[] = [];
  let from = 0;
  walkDiff(plain, (start, end, kind) => {
    if (kind === 'body' || end === start || plain[end - 1] !== '\r') return;
    parts.push(plain.slice(from, end - 1));
    from = end;
  });
  return parts.join('') + plain.slice(from);
}

const EMPTY =
  'the diff is empty: no changes were found. For committed work compare with the base: git diff --merge-base main. ' +
  'git diff leaves out new files that git does not track: add each with git diff --no-index /dev/null <file>. ' +
  'If git printed an error, fix that first.';

const NO_DIFF =
  'the input is not a diff: it has no "diff --git" line and no hunk under "---" and "+++" lines. ' +
  'Pass the output of git diff itself, without --stat or --name-only.';

const COMBINED =
  'the input has a combined diff (of a merge), which cannot be shown. Compare with one parent: ' +
  'git diff <merge>^1 <merge>. During an unfinished merge: git diff HEAD.';

/** Why the page cannot show this text; null when it can. */
export function diffProblem(text: string): string | null {
  if (text.trim() === '') return EMPTY;
  let files = false;
  let combined = false;
  walkDiff(text, (start, _end, kind) => {
    if (kind !== 'outside' || combined) return;
    combined = text.startsWith('diff --cc ', start) || text.startsWith('diff --combined ', start) || text.startsWith('@@@', start);
    files ||= text.startsWith('diff --git ', start) || plainFileAt(text, start);
  });
  if (combined) return COMBINED;
  return files ? null : NO_DIFF;
}
