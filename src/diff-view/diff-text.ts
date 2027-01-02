// A diff as text: which of its lines are the changed files' own and which are git's, git's
// colouring taken out, and why a text is no diff the page can show. The CLI and the core import it:
// no DOM, no Node APIs, no library.

/** What a line of a diff is: a hunk's `@@` line, a line inside a hunk, or anything around the hunks. */
export type DiffLineKind = 'outside' | 'hunk' | 'body';

const HUNK = /@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/y;

/**
 * Goes through the lines of a diff. A hunk's `@@` line says how many lines it has, so a line inside
 * a hunk is never taken for a header, whatever its text looks like. `end` is the place of the
 * line's `\n`, or the text's length. `hunkEnd` is called after a hunk's last line: `whole` is false
 * when the hunk has other lines than its `@@` line counts, or no changed one.
 */
export function walkDiff(
  text: string,
  visit: (start: number, end: number, kind: DiffLineKind) => void,
  hunkEnd?: (whole: boolean) => void,
): void {
  // The lines still to come in this hunk, of the old and of the new file.
  let oldLines = 0;
  let newLines = 0;
  let inHunk = false;
  let changed = false;
  const endHunk = () => {
    if (inHunk) hunkEnd?.(changed && oldLines === 0 && newLines === 0);
  };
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
        changed ||= removed || added;
      }
    }
    if (kind === 'outside') {
      endHunk();
      HUNK.lastIndex = start;
      const hunk = HUNK.exec(text);
      inHunk = hunk !== null;
      if (hunk) {
        kind = 'hunk';
        changed = false;
        oldLines = Number(hunk[1] ?? 1);
        newLines = Number(hunk[2] ?? 1);
      }
    }
    visit(start, end, kind);
    start = end + 1;
  }
  endHunk();
}

/** Whether a line is empty, but for a `\r`. */
export function isBlank(text: string, start: number, end: number): boolean {
  return end === start || (end === start + 1 && text[start] === '\r');
}

const PLAIN_FILE = /--- [^\n]*\n\+\+\+ [^\n]*\n@@ -\d/y;

/** Whether a file's part of a diff that git did not make (`diff -u`) starts at this line. */
export function plainFileAt(text: string, start: number): boolean {
  return matchesAt(PLAIN_FILE, text, start);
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
  'the diff is empty: no changes were found. If git printed an error, fix that first. ' +
  'The command in mindal view diff --help takes in committed work and new files. ' +
  'If the work was committed on main itself, name the commit before its first one as the base: --merge-base <first commit>^.';

const NO_DIFF =
  'the input is not a diff: it has no "diff --git" line and no hunk under "---" and "+++" lines. ' +
  'Pass the output of git diff itself, without --stat or --name-only.';

const COMBINED =
  'the input has a combined diff (of a merge), which cannot be shown. Compare with one parent: ' +
  'git diff <merge>^1 <merge>. During an unfinished merge: git diff HEAD.';

const SUBMODULE =
  'the input names a changed submodule without a diff of it (the git setting diff.submodule), which cannot be shown. ' +
  'Run git diff with --submodule=short.';

const UNMERGED =
  'the input names a file of an unfinished merge without its changes ("* Unmerged path"), which cannot be shown. ' +
  'Compare the working tree with the last commit: git diff HEAD.';

const NOT_SHOWN =
  'the input has lines of diff -r that name files without their changes ("Only in ...", "Binary files ... differ", "File ... is a directory while file ..."), which cannot be shown. ' +
  'Compare the folders with git: git diff --no-index <old folder> <new folder>.';

const UNREADABLE =
  'a hunk of the diff does not have the removed and added lines that its "@@" line counts, so it cannot be shown. ' +
  'Pass the whole output of git diff, without --word-diff or --color-words, and do not cut or edit it.';

/** What git writes for a submodule under `diff.submodule=log` or `diff`, in place of a file's header. */
const SUBMODULE_LINE = /Submodule .+ (?:contains (?:untracked|modified) content|[0-9a-f]{4,}\.{2,3}[0-9a-f]{4,}(?: \([^)\n]*\))?:?)\r?(?:\n|$)/y;

/** What `diff -r` writes for a file in one folder only, for two of another kind (a file and a folder) and for links to other places. */
const ONLY_NAMED = /Only in [^\n]+: [^\n]|File [^\n]+ is an? [^\n]+ while file [^\n]+ is an? [^\n]|Symbolic links [^\n]+ and [^\n]+ differ\r?(?:\n|$)/y;
/** What it writes for binary files, where git has a file's header around it. */
const BINARY_FILES = /Binary files [^\n]+ and [^\n]+ differ\r?(?:\n|$)/y;

function matchesAt(pattern: RegExp, text: string, start: number): boolean {
  pattern.lastIndex = start;
  return pattern.test(text);
}

/** What an `outside` line shows to be left out of the page; null for any other line. */
function lineProblem(text: string, start: number): string | null {
  if (text.startsWith('diff --cc ', start) || text.startsWith('diff --combined ', start) || text.startsWith('@@@', start)) return COMBINED;
  if (text.startsWith('* Unmerged path ', start)) return UNMERGED;
  return matchesAt(SUBMODULE_LINE, text, start) ? SUBMODULE : null;
}

/** Why the page cannot show this text; null when it can. */
export function diffProblem(text: string): string | null {
  if (text.trim() === '') return EMPTY;
  let files = false;
  let problem: string | null = null;
  let inGitHeader = false;
  // Whether a line before the first file looks like one of `diff -r`: before git's files it is a message's.
  let namedBefore = false;
  walkDiff(
    text,
    (start, end, kind) => {
      if (kind !== 'outside' || isBlank(text, start, end)) {
        inGitHeader = false;
        return;
      }
      if (problem) return;
      problem = lineProblem(text, start);
      const git = text.startsWith('diff --git ', start);
      const plain = !git && plainFileAt(text, start);
      inGitHeader ||= git;
      const binary = matchesAt(BINARY_FILES, text, start);
      if ((binary && !inGitHeader) || matchesAt(ONLY_NAMED, text, start)) {
        if (files) problem ??= NOT_SHOWN;
        else namedBefore = true;
      }
      // In git's header it is the last line.
      if (binary) inGitHeader = false;
      if (plain && !files && namedBefore) problem ??= NOT_SHOWN;
      files ||= git || plain;
    },
    (whole) => {
      // A hunk before the first file is a part of a message around the diff.
      if (files && !whole) problem ??= UNREADABLE;
    },
  );
  return problem ?? (files ? null : NO_DIFF);
}
