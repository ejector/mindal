// Short, prefixed, never-reused IDs (`ws_…`, `s_…`, `sp_…`, `ov_…`).
import { randomInt } from 'node:crypto';

/** Workspaces, sessions, splits, and the overlays over sessions (`overlays.ts`). */
export type IdKind = 'ws' | 's' | 'sp' | 'ov';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const BASE_LENGTH = 4;
const TRIES_PER_LENGTH = 16;

/** True for a string shaped like an ID of the given kind (`ws_k3f9`, `s_a1b2`, `sp_c3d4`). */
export function isId(kind: IdKind, value: string): boolean {
  return new RegExp(`^${kind}_[0-9a-z]+$`).test(value);
}

/**
 * A new random ID such as `ws_k3f9` or `s_a1b2`. `isTaken` says whether an ID is already
 * present in the state (live or retired); such IDs are never returned. The random part
 * starts at 4 characters and grows when collisions keep happening.
 */
export function newId(kind: IdKind, isTaken: (id: string) => boolean = () => false): string {
  for (let length = BASE_LENGTH; ; length++) {
    for (let i = 0; i < TRIES_PER_LENGTH; i++) {
      let suffix = '';
      for (let j = 0; j < length; j++) suffix += ALPHABET[randomInt(ALPHABET.length)];
      const id = `${kind}_${suffix}`;
      if (!isTaken(id)) return id;
    }
  }
}
