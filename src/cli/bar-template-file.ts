// The session bar's template on disk: `<dataDir>/bar.txt` when the user has one (`mindal bar
// customize` copies the default there for editing), else the built-in default (`bar-default.txt`).
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../core/atomic-write';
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
  return { type: 'text', text: text.length > 120 ? `${text.slice(0, 119)}…` : text, color: 'red', title: text.slice(0, 500) };
}

/**
 * The template to use: `<dataDir>/bar.txt` if it exists, else the default. A file that cannot be
 * read or is larger than 64 KB gives the default with a red item saying why.
 */
export function readBarTemplate(dataDir: string): BarTemplate {
  const path = barTemplatePath(dataDir);
  try {
    const size = statSync(path).size;
    if (size > MAX_BAR_TEMPLATE_BYTES) {
      return { text: DEFAULT_BAR_TEMPLATE, path: null, errors: [errorItem(`larger than ${MAX_BAR_TEMPLATE_BYTES / 1024} KB, the default is used`)] };
    }
    return { text: readFileSync(path, 'utf8'), path, errors: [] };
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
