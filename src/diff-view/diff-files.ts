// The files of a diff for the page: their paths, what happened to them, their counts and their
// parsed hunks. The hunks are read by `@pierre/diffs`; the headers are read here, since the library
// does not tell binary files and misses names under some git settings. No DOM.
import { processFile, type FileDiffMetadata } from '@pierre/diffs';
import { isBlank, plainFileAt, walkDiff } from './diff-text';
import { languageOf } from './languages';

export type FileKind = 'changed' | 'new' | 'deleted' | 'renamed' | 'copied';

export interface DiffFile {
  /** Unique in the diff: the path, with a number when the diff names the file again. */
  readonly id: string;
  readonly path: string;
  /** The path before, when it was another one. */
  readonly oldPath: string | null;
  readonly kind: FileKind;
  readonly added: number;
  readonly removed: number;
  readonly binary: boolean;
  /** The file's mode when the diff changes it. */
  readonly mode: { readonly from: string; readonly to: string } | null;
  /** The hunks as the library draws them, with this file's names and language. */
  readonly diff: FileDiffMetadata;
}

const KIND_MARKS: Readonly<Record<FileKind, string | null>> = { changed: null, new: 'New', deleted: 'Deleted', renamed: 'Renamed', copied: 'Copied' };

/** What the page says of a file besides its lines: what happened to it, and what no line shows. */
export function fileMarks({ kind, binary, mode, diff }: DiffFile): string[] {
  const marks = [KIND_MARKS[kind], binary ? 'Binary' : null, mode && `Mode ${mode.from} → ${mode.to}`].filter((mark) => mark !== null);
  // A new or a deleted file without lines is an empty one.
  if ((kind === 'new' || kind === 'deleted') && !binary && diff.hunks.length === 0) marks.push('Empty');
  return marks;
}

/**
 * How long a file's part of the diff may be, in characters, to be highlighted: the library highlights
 * all of a file's lines at once when the file comes into view, and the page stands still for that time.
 */
export const MAX_HIGHLIGHT_LENGTH = 500_000;

/** A file's part of the diff: its header lines and its hunks' text. */
interface FilePart {
  readonly header: string[];
  /** Pieces of the hunks' text, in order. */
  readonly hunks: string[];
}

export function diffFiles(text: string): DiffFile[] {
  const seen = new Map<string, number>();
  return fileParts(text).map((part) => {
    const header = readHeader(part.header);
    const { path, oldPath, kind, mode } = header;
    // The library reads its own header, so that it finds the names nowhere and reports nothing.
    const hunks = part.hunks.join('');
    const diff = processFile(`diff --git a/x b/x\n${hunks}`, { isGitDiff: true })!;
    const moved = kind === 'renamed' || kind === 'copied';
    diff.name = path;
    diff.prevName = moved ? (oldPath ?? undefined) : undefined;
    diff.type = moved ? (diff.hunks.length > 0 ? 'rename-changed' : 'rename-pure') : kind === 'changed' ? 'change' : kind;
    diff.lang = hunks.length > MAX_HIGHLIGHT_LENGTH ? 'text' : languageOf(path);
    diff.prevMode = mode?.from;
    diff.mode = mode?.to;
    const times = (seen.get(path) ?? 0) + 1;
    seen.set(path, times);
    return {
      ...header,
      // No path has `//` in it.
      id: times === 1 ? path : `${path}//${times}`,
      added: diff.hunks.reduce((sum, hunk) => sum + hunk.additionLines, 0),
      removed: diff.hunks.reduce((sum, hunk) => sum + hunk.deletionLines, 0),
      diff,
    };
  });
}

function fileParts(text: string): FilePart[] {
  const parts: FilePart[] = [];
  let part: FilePart | null = null;
  let inHeader = false;
  // The piece of the hunks' text that goes on: up to `to`, -1 when there is none.
  let from = -1;
  let to = -1;
  const endPiece = () => {
    if (from !== -1) part?.hunks.push(text.slice(from, to));
    from = -1;
  };
  walkDiff(text, (start, end, kind) => {
    if (kind === 'outside') {
      endPiece();
      const git = text.startsWith('diff --git ', start);
      if (git || (!inHeader && plainFileAt(text, start))) {
        part = { header: [], hunks: [] };
        parts.push(part);
        inHeader = true;
      }
      // A header ends at its first hunk or at an empty line; a commit's message may follow.
      if (isBlank(text, start, end)) inHeader = false;
      if (inHeader) part!.header.push(text.slice(start, end));
      return;
    }
    inHeader = false;
    // The library takes no empty line for an unchanged one.
    if (kind === 'body' && isBlank(text, start, end)) {
      endPiece();
      part?.hunks.push(` ${text.slice(start, end)}\n`);
      return;
    }
    if (from === -1) from = start;
    to = Math.min(end + 1, text.length);
  });
  endPiece();
  return parts;
}

function readHeader(lines: readonly string[]): Pick<DiffFile, 'path' | 'oldPath' | 'kind' | 'binary' | 'mode'> {
  /** What follows the words a header line begins with. */
  const after = (words: string) => lines.find((line) => line.startsWith(words))?.slice(words.length);
  const [oldName, newName] = readNames(after);
  const oldMode = after('old mode ');
  const newMode = after('new mode ');
  let kind: FileKind = 'changed';
  if (after('new file mode ') !== undefined || oldName === null) kind = 'new';
  else if (after('deleted file mode ') !== undefined || newName === null) kind = 'deleted';
  else if (after('rename from ') !== undefined) kind = 'renamed';
  else if (after('copy from ') !== undefined) kind = 'copied';
  const path = newName ?? oldName ?? '';
  return {
    path,
    oldPath: oldName === null || oldName === path ? null : oldName,
    kind,
    binary: after('Binary files ') !== undefined || lines.includes('GIT binary patch'),
    mode: oldMode !== undefined && newMode !== undefined ? { from: oldMode, to: newMode } : null,
  };
}

/** A file's old and new name; null for a side without the file. */
type Names = readonly [oldName: string | null, newName: string | null];

/** The names in a file's header, without git's prefixes (`withoutPrefixes` says which). */
function readNames(after: (words: string) => string | undefined): Names {
  const from = after('rename from ') ?? after('copy from ');
  const to = after('rename to ') ?? after('copy to ');
  // These lines never have a prefix.
  if (from !== undefined && to !== undefined) return [fileName(from), fileName(to)];
  const oldLine = after('--- ');
  const newLine = after('+++ ');
  const names: Names | null = oldLine === undefined || newLine === undefined ? null : [realName(oldLine), realName(newLine)];
  if (names && names[0] !== null && names[1] !== null) return withoutPrefixes(names[0], names[1]);
  // The `diff --git` line names both sides also when one has no file. Names with spaces are not
  // quoted there, so the line is read as one name twice; it has two different ones only in
  // `git diff --no-index` of two files.
  const git = after('diff --git ') ?? '';
  const twice = nameTwice(git);
  if (twice) return names ? [names[0] && twice[0], names[1] && twice[1]] : twice;
  if (names) return [names[0] && names[0].replace(/^a\//, ''), names[1] && names[1].replace(/^b\//, '')];
  const binary = /^(.*?) and (.*) differ$/.exec(after('Binary files ') ?? '') ?? /^(\S*) (.*)$/.exec(git);
  return binary ? withoutPrefixes(fileName(binary[1]!), fileName(binary[2]!)) : [git, git];
}

/** The name in `<name> <name>`, where the two differ at most in their prefixes; null when they do not match. */
function nameTwice(text: string): [string, string] | null {
  const split = (space: number): [string, string] | null => {
    const names = withoutPrefixes(fileName(text.slice(0, space)), fileName(text.slice(space + 1)));
    return names[0] === names[1] ? names : null;
  };
  // The middle, but for prefixes of different lengths.
  const middle = (text.length - 1) / 2;
  const names = text[middle] === ' ' ? split(middle) : null;
  if (names) return names;
  for (let space = text.indexOf(' '); space !== -1; space = text.indexOf(' ', space + 1)) {
    const uneven = split(space);
    if (uneven) return uneven;
  }
  return null;
}

/** One of git's prefixes. */
const PREFIX = /^[a-z0-9]\//;

/**
 * Names without git's prefixes: `a/` and `b/`, other letters under `diff.mnemonicPrefix`, or any two
 * different folder names (`diff.srcPrefix` and `diff.dstPrefix`, `diff -u old/x new/x`) before the
 * same name. Equal names have none (`diff.noprefix`). A prefix of several folders, or one that does
 * not end in `/`, stays in the name.
 */
function withoutPrefixes(oldName: string, newName: string): [string, string] {
  if (oldName === newName) return [oldName, newName];
  if (PREFIX.test(oldName) && PREFIX.test(newName)) return [oldName.slice(2), newName.slice(2)];
  const oldSlash = oldName.indexOf('/');
  const newSlash = newName.indexOf('/');
  const [oldRest, newRest] = [oldName.slice(oldSlash + 1), newName.slice(newSlash + 1)];
  return oldSlash > 0 && newSlash > 0 && oldRest === newRest ? [oldRest, newRest] : [oldName, newName];
}

/** The name in a `---` or `+++` line; null for a side without the file. */
function realName(line: string): string | null {
  const name = fileName(line);
  return name === '/dev/null' ? null : name;
}

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/**
 * A name as git writes it: in quotes with C's escapes when it has unusual characters (their UTF-8
 * bytes in octal), else as it is, up to a tab (after it `diff -u` puts the time).
 */
function fileName(text: string): string {
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(text)?.[1];
  if (quoted === undefined) return text.split('\t', 1)[0]!;
  const encoder = new TextEncoder();
  const bytes = [...quoted.matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g)].flatMap(([piece, octal, escaped]) =>
    octal !== undefined ? [parseInt(octal, 8)] : escaped !== undefined ? [ESCAPES[escaped] ?? escaped.charCodeAt(0)] : [...encoder.encode(piece)],
  );
  return new TextDecoder().decode(new Uint8Array(bytes));
}
