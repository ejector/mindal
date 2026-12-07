// Key names (`enter`, `ctrl+c`, …) to the byte sequences a terminal sends for them.
// Used by `session press`; names are case-insensitive.
import { MindalError } from './protocol';

export const KEY_NAMES = [
  'enter',
  'tab',
  'esc',
  'backspace',
  'delete',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pgup',
  'pgdn',
  'space',
] as const;

export interface KeyModes {
  /** DECCKM (application cursor keys, set by full-screen programs): arrows and Home/End send `ESC O x`. */
  applicationCursorKeys?: boolean;
}

const FIXED: Record<string, string> = {
  enter: '\r',
  tab: '\t',
  esc: '\x1b',
  backspace: '\x7f',
  delete: '\x1b[3~',
  pgup: '\x1b[5~',
  pgdn: '\x1b[6~',
  space: ' ',
};

/** Cursor keys: the final byte of `ESC [ x` (normal) or `ESC O x` (application cursor mode). */
const CURSOR: Record<string, string> = { up: 'A', down: 'B', right: 'C', left: 'D', home: 'H', end: 'F' };

/** The bytes for a key name; an unknown name throws `invalid_params`. */
export function keySequence(name: string, modes: KeyModes = {}): string {
  const key = name.trim().toLowerCase();
  const fixed = FIXED[key];
  if (fixed !== undefined) return fixed;
  const cursor = CURSOR[key];
  if (cursor !== undefined) return (modes.applicationCursorKeys ? '\x1bO' : '\x1b[') + cursor;
  const ctrl = /^ctrl\+([a-z])$/.exec(key);
  if (ctrl) return String.fromCharCode(ctrl[1]!.charCodeAt(0) - 96);
  throw new MindalError('invalid_params', `Unknown key: ${name}. Known keys: ${KEY_NAMES.join(', ')}, ctrl+<letter>`);
}

/** True when `name` is a key `keySequence` knows. */
export function isKnownKey(name: string): boolean {
  try {
    keySequence(name);
    return true;
  } catch {
    return false;
  }
}
