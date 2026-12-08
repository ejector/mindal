// The session bar's template on disk: `<dataDir>/bar.txt` when the user has one (`mindal bar
// customize` copies the default there for editing), else the built-in default (`bar-default.txt`).
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../core/atomic-write';
import { barErrorItem } from '../core/bar-template';
import type { BarItem } from '../core/types';
import defaultTemplate from './bar-default.txt?raw';

/** The built-in template. */
export const DEFAULT_BAR_TEMPLATE: string = defaultTemplate;
/** The user's template in the data folder. */
export const BAR_TEMPLATE_FILE = 'bar.txt';
/** A larger template file is not read. */
export const MAX_BAR_TEMPLATE_BYTES = 64 * 1024;

export interface BarTemplate {
  /** The template's text. */
  text: string;
  /** The file it came from, or null for the built-in default. */
  path: string | null;
  /** A file that could not be read: red items to draw in front of the line (`withBarErrors`). */
  errors: BarItem[];
}

export function barTemplatePath(dataDir: string): string {
  return join(dataDir, BAR_TEMPLATE_FILE);
}

function errorItem(message: string): BarItem {
  const text = `${BAR_TEMPLATE_FILE}: ${message}`;
  return barErrorItem(text, text);
}

/** At most `max` bytes of the open file `fd`, read from its start. */
function readUpTo(fd: number, max: number): Buffer {
  const buffer = Buffer.alloc(max);
  let length = 0;
  while (length < max) {
    const read = readSync(fd, buffer, length, max - length, length);
    if (read === 0) break;
    length += read;
  }
  return buffer.subarray(0, length);
}

/**
 * The template to use: `<dataDir>/bar.txt` if it exists, else the default. A file that cannot be
 * read, is not a regular file (a FIFO or a device would block the read or never end) or is larger
 * than 64 KB gives the default with a red item saying why.
 */
export function readBarTemplate(dataDir: string): BarTemplate {
  const path = barTemplatePath(dataDir);
  const tooLarge = (): BarTemplate => ({
    text: DEFAULT_BAR_TEMPLATE,
    path: null,
    errors: [errorItem(`larger than ${MAX_BAR_TEMPLATE_BYTES / 1024} KB, the default is used`)],
  });
  try {
    // Non-blocking: opening a FIFO without a writer would wait; the type is checked on the open file.
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile()) {
        return { text: DEFAULT_BAR_TEMPLATE, path: null, errors: [errorItem('not a regular file, the default is used')] };
      }
      if (stats.size > MAX_BAR_TEMPLATE_BYTES) return tooLarge();
      // The file may grow after the fstat: one byte more than allowed tells.
      const bytes = readUpTo(fd, MAX_BAR_TEMPLATE_BYTES + 1);
      if (bytes.length > MAX_BAR_TEMPLATE_BYTES) return tooLarge();
      return { text: bytes.toString('utf8'), path, errors: [] };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: DEFAULT_BAR_TEMPLATE, path: null, errors: [] };
    return { text: DEFAULT_BAR_TEMPLATE, path: null, errors: [errorItem(`${(error as Error).message}; the default is used`)] };
  }
}

/**
 * Copies the default template to `<dataDir>/bar.txt` for editing, unless the file is there
 * already (an edited one is kept). `created` says whether it was written.
 */
export function customizeBar(dataDir: string): { path: string; created: boolean } {
  const path = barTemplatePath(dataDir);
  try {
    statSync(path);
    return { path, created: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  atomicWrite(path, DEFAULT_BAR_TEMPLATE, 0o644);
  return { path, created: true };
}
