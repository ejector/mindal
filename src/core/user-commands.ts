// The user's own commands (`commands` in the settings file): each opens a program as an overlay over
// the selected session, by its key or its item in the Commands menu. Checks the list for a platform
// and says what is wrong with it, naming each command. One wrong entry changes no other. No Node
// APIs and no YAML: `settings.ts` reads the list out of the file. The keys that Mindal takes itself
// are those of the table in `src/preload/commands.ts`.
import { canonicalAccelerator, takenAccelerators } from '../preload/commands';
import { COMMANDS_KEY, SETTINGS_FILE } from './settings-table';
import type { UserCommand } from './types';

/** An entry of the list: its fields with their plain values, or null when it is no map. */
export type CommandEntry = ReadonlyMap<string, unknown> | null;

export interface CheckedCommands {
  commands: UserCommand[];
  /** The mistakes, each naming the file and the command (its place in the list, from 1, without a name). */
  problems: string[];
}

const FIELDS = ['name', 'key', 'run', 'wait'];

/** The key of the default file's example: free on every platform. */
export function exampleCommandKey(platform: string): string {
  return platform === 'darwin' ? 'Cmd+G' : 'Ctrl+Shift+G';
}

/** A field's text without the spaces around it; null when it is not there or empty, undefined when it is no text. */
function textField(entry: ReadonlyMap<string, unknown>, field: string): string | null | undefined {
  const value = entry.get(field) ?? null;
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  return value.trim() === '' ? null : value.trim();
}

/** What is wrong with a command's key, or its canonical form. `owners`: the keys of the earlier commands. */
function checkKey(value: unknown, platform: string, taken: ReadonlySet<string>, owners: ReadonlyMap<string, string>): { key: string } | { problem: string } {
  const mac = platform === 'darwin';
  const key = typeof value === 'string' ? canonicalAccelerator(value) : null;
  if (key === null) return { problem: `${typeof value === 'string' ? JSON.stringify(value) : 'its value'} is not a key (like ${exampleCommandKey(platform)})` };
  const modifiers = key.split('+').slice(0, -1);
  if (!mac && modifiers.includes('Cmd')) return { problem: `${key}: Cmd is on macOS only` };
  const functionKey = /(^|\+)F\d+$/.test(key);
  if (!functionKey && !modifiers.some((name) => name !== 'Shift')) return { problem: `${key} needs ${mac ? 'Cmd, Ctrl or Alt' : 'Ctrl or Alt'}` };
  if (taken.has(key)) return { problem: `${key} is a key of Mindal itself` };
  const owner = owners.get(key);
  if (owner !== undefined) return { problem: `${key} is the key of ${JSON.stringify(owner)} already` };
  return { key };
}

/** The commands of the list (null: `commands` is no list) on `platform`, and what is wrong with it. */
export function userCommands(entries: readonly CommandEntry[] | null, platform: string): CheckedCommands {
  if (entries === null) return { commands: [], problems: [`${SETTINGS_FILE}: ${COMMANDS_KEY} must be a list of commands (each "- name: …" with its "run: …"); it is ignored`] };
  const commands: UserCommand[] = [];
  const problems: string[] = [];
  const names = new Set<string>();
  const owners = new Map<string, string>();
  const taken = new Set(takenAccelerators(platform).map((accelerator) => canonicalAccelerator(accelerator) ?? accelerator));
  entries.forEach((entry, index) => {
    const place = `${COMMANDS_KEY}[${index + 1}]`;
    const report = (shown: string, problem: string): void => void problems.push(`${SETTINGS_FILE}: ${shown}: ${problem}`);
    if (entry === null) return report(place, 'not a map with name and run; it is left out');

    const name = textField(entry, 'name');
    const run = textField(entry, 'run');
    // The name is a menu item's label and part of messages: one line, no control characters.
    const usable = typeof name === 'string' && !/[\p{Cc}\u2028\u2029]/u.test(name);
    const shown = usable ? `command ${JSON.stringify(name)}` : place;
    for (const field of entry.keys()) if (!FIELDS.includes(field)) report(shown, `unknown field ${JSON.stringify(field)}; it is ignored`);
    if (name === null) report(shown, 'no name; it is left out');
    else if (!usable) report(shown, 'name must be one line of text (in quotes when it is a number or true or false); it is left out');
    else if (names.has(name)) report(`${shown} (${place})`, 'an earlier command has this name; it is left out');
    if (run === null) report(shown, 'no run (its command line); it is left out');
    else if (run === undefined) report(shown, 'run must be text (in quotes when it is a number or true or false); it is left out');
    if (!usable || names.has(name) || typeof run !== 'string') return;

    const wait = entry.get('wait') ?? false;
    if (typeof wait !== 'boolean') report(shown, 'wait must be true or false; false is used');
    const command: UserCommand = { name, key: null, run, wait: wait === true };
    const keyValue = entry.get('key') ?? null;
    if (keyValue !== null) {
      const checked = checkKey(keyValue, platform, taken, owners);
      if ('key' in checked) {
        command.key = checked.key;
        owners.set(checked.key, name);
      } else report(shown, `${checked.problem}; the command has no key`);
    }
    names.add(name);
    commands.push(command);
  });
  return { commands, problems };
}
