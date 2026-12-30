// What the line at a text page's bottom says about the file: whether the page follows it, what came
// while it is paused, which part of a large file it shows. No DOM.
import type { TextFile } from './text-file';

/** What the line tells of; `log` is whether the file is a log by its name. */
export type BottomLineState = Pick<TextFile, 'missing' | 'following' | 'holdsStart' | 'holdsEnd' | 'pausedAtLimit' | 'newLines' | 'fileSize'> & {
  log: boolean;
  /** Whether no text is held. */
  empty: boolean;
};

export interface BottomLine {
  text: string;
  /** The text of the button that goes to the file's end and follows it from there; null without one. */
  button: 'Resume' | 'Go to end' | null;
}

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

/** A file's size in the largest unit it has one of: `640 KB`, `300 MB`, `1.2 GB`. */
export function sizeText(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  return bytes >= MB ? `${Math.round(bytes / MB)} MB` : `${Math.max(1, Math.round(bytes / KB))} KB`;
}

/** What came since following paused; null for nothing. A page paused at its limit reads no further, so it cannot count. */
function news({ pausedAtLimit, newLines }: BottomLineState): string | null {
  if (pausedAtLimit) return 'more new lines';
  return newLines > 0 ? `${newLines.toLocaleString('en-US')} new ${newLines === 1 ? 'line' : 'lines'}` : null;
}

/** Which part of the file is shown; null for all of it. */
function part({ holdsStart, holdsEnd, fileSize }: BottomLineState): string | null {
  if (holdsStart && holdsEnd) return null;
  return `${holdsStart ? 'First part' : holdsEnd ? 'Last part' : 'Part'} of a ${sizeText(fileSize)} file`;
}

/** The line's text and button; null when there is nothing to say: a text file shown whole, not at its end. */
export function bottomLine(state: BottomLineState): BottomLine | null {
  if (state.missing) return { text: state.empty ? 'File not found' : 'File not found: this is the text last read', button: null };
  if (state.following) return { text: state.holdsEnd ? ['Following', part(state)].filter(Boolean).join(' · ') : 'Reading the end…', button: null };
  const parts = [state.log ? 'Paused' : null, news(state), part(state)].filter((text) => text !== null);
  if (parts.length === 0) return null;
  const text = parts.join(' · ');
  return { text: text[0]!.toUpperCase() + text.slice(1), button: state.log && (state.holdsEnd || state.pausedAtLimit) ? 'Resume' : 'Go to end' };
}
