// The table of app settings (`SETTINGS`: key, default, check, comment) and their defaults. No
// Node APIs and no YAML: the Model takes its default settings from here; `settings.ts` reads and
// writes the file.
import { isHexColor, type AppSettings } from './types';

/** A setting's value as it is kept: a number, a string, a boolean or a list of words. */
export type SettingValue = number | string | boolean | string[];

export interface SettingSpec {
  /** The key in the file and on the command line: `<section>.<name>`. */
  key: string;
  /** The key's path in the YAML document. */
  path: [string, string];
  default: SettingValue;
  /** What the value may be, for messages: `a whole number from 20 to 48`. */
  allowed: string;
  /** What the value may be on the command line, for `settings set`'s message, when it differs from `allowed`. */
  allowedText?: string;
  /** The range in short, for `mindal settings`: `20–48 px`. */
  range: string;
  /** The comment after the key in the default file. */
  comment: string;
  /** The smallest value of a whole-number setting (the settings window's number field). */
  min?: number;
  /** The largest value of a whole-number setting. */
  max?: number;
  /**
   * The value from the file (a YAML sequence as an array), checked (a hex colour lower-cased, a
   * list without duplicates), or undefined when it is wrong.
   */
  check(value: unknown): SettingValue | undefined;
  /** The value given on the command line, checked, or undefined when it is wrong. */
  fromText(text: string): SettingValue | undefined;
  /** Puts a checked value into `values`. */
  apply(values: AppSettings, value: SettingValue): void;
  /** The value in use. */
  get(values: AppSettings): SettingValue;
}

/** A value as `mindal settings` and the messages show it: a list as `[a, b]`. */
export function showValue(value: SettingValue): string {
  return Array.isArray(value) ? `[${value.join(', ')}]` : String(value);
}

/** Whether two values are the same, a list by its items. */
export function sameValue(a: SettingValue, b: SettingValue): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => item === b[i]);
  }
  return a === b;
}

type Sections = Record<string, Record<string, SettingValue>>;

/** The parts every kind shares: the key's path, and reading and writing the value in `AppSettings`. */
function base(key: string): Pick<SettingSpec, 'key' | 'path' | 'apply' | 'get'> {
  const [section, name] = key.split('.') as [string, string];
  return {
    key,
    path: [section, name],
    // A list is copied, so the defaults' lists are never shared.
    apply: (values, value) => ((values as unknown as Sections)[section]![name] = Array.isArray(value) ? [...value] : value),
    get: (values) => (values as unknown as Sections)[section]![name]!,
  };
}

function integerSetting(key: string, min: number, max: number, unit: 'px' | 'pt', defaultValue: number, comment: string): SettingSpec {
  const check = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
  return {
    ...base(key),
    default: defaultValue,
    allowed: `a whole number from ${min} to ${max}`,
    range: `${min}–${max} ${unit}`,
    comment,
    min,
    max,
    check,
    fromText: (text) => (/^[+-]?\d+$/.test(text.trim()) ? check(Number(text.trim())) : undefined),
  };
}

function colorSetting(key: string, defaultValue: string, comment: string): SettingSpec {
  const check = (value: unknown): string | undefined => (isHexColor(value) ? value.toLowerCase() : undefined);
  return {
    ...base(key),
    default: defaultValue,
    allowed: 'a hex colour #rgb or #rrggbb (in quotes in the file: "#d4d4d4")',
    range: '#rgb or #rrggbb',
    comment,
    check,
    fromText: (text) => check(text.trim()),
  };
}

function booleanSetting(key: string, defaultValue: boolean, comment: string): SettingSpec {
  const check = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
  return {
    ...base(key),
    default: defaultValue,
    allowed: 'true or false',
    range: 'true or false',
    comment,
    check,
    fromText: (text) => (text.trim() === 'true' ? true : text.trim() === 'false' ? false : undefined),
  };
}

/** A non-empty string (spaces around it trimmed) that matches `pattern` when one is given. */
function stringSetting(key: string, defaultValue: string, allowed: string, range: string, comment: string, pattern?: RegExp): SettingSpec {
  const check = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    return text !== '' && (pattern === undefined || pattern.test(text)) ? text : undefined;
  };
  return { ...base(key), default: defaultValue, allowed, range, comment, check, fromText: check };
}

/**
 * A list item: a word without spaces, commas or brackets (on the command line a comma separates
 * items and `[a, b]` is a list) that does not start with `#` or `-` (not a program name).
 */
const LIST_ITEM = /^(?![#-])[^\s,[\]]+$/;

/** What a list's items are: any words (`what` names them), or only some (`choices`). */
type ListItems = { what: string } | { choices: readonly string[] };

/**
 * A list of words (a YAML sequence of strings); duplicates are dropped. With `choices`, every item
 * must be one of them. On the command line: words separated by commas, or in brackets as in the
 * file (`[a, b]`); `''` or `[]` for the empty list.
 */
function listSetting(key: string, defaultValue: string[], comment: string, items: ListItems): SettingSpec {
  const choices = 'choices' in items ? items.choices : undefined;
  const check = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const list: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string' || !LIST_ITEM.test(item)) return undefined;
      if (choices !== undefined && !choices.includes(item)) return undefined;
      if (!list.includes(item)) list.push(item);
    }
    return list;
  };
  const what = 'choices' in items ? items.choices.join(', ') : items.what;
  const example = choices ?? defaultValue;
  return {
    ...base(key),
    default: defaultValue,
    allowed: `a list of ${what} (like [${example.join(', ')}] or [])`,
    allowedText: `a list of ${what} separated by commas (like ${example.join(',')} or '')`,
    range: `list of ${what}`,
    comment,
    check,
    fromText: (text) => {
      const trimmed = text.trim();
      const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
      return check(
        inner
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item !== ''),
      );
    },
  };
}

/** What `terminal.theme` may be: a built-in theme's name or a theme file's name without `.json`. */
export const THEME_NAME = /^[A-Za-z0-9_-]+$/;

/** The terminal's font list by default (the one Mindal used before it was a setting). */
export const DEFAULT_TERMINAL_FONT_FAMILY = 'Menlo, Monaco, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace';

/** `terminal.font-size`: its limits (the zoom keeps within them too) and default, in CSS pixels. */
export const TERMINAL_FONT_SIZE = { min: 6, max: 48, default: 13 } as const;

/** The statuses `notifications.statuses` may list. */
export const NOTIFY_STATUSES = ['blocked', 'done'] as const;

/** Every setting, in the order of the default file. */
export const SETTINGS: readonly SettingSpec[] = [
  integerSetting('bar.height', 20, 48, 'px', 28, 'session bar height, 20–48 px'),
  integerSetting('bar.font-size', 9, 20, 'px', 12, 'session bar text, 9–20 px'),
  colorSetting('bar.color', '#d4d4d4', 'session bar text colour, #rgb or #rrggbb'),
  booleanSetting('restore.enabled', false, 'retype the saved commands of stopped sessions, true or false'),
  listSetting('restore.commands', ['claude'], 'the programs restore.enabled retypes', { what: 'program names' }),
  listSetting('notifications.statuses', [], 'notify when a session becomes blocked or done: [blocked, done]', { choices: NOTIFY_STATUSES }),
  booleanSetting('notifications.sound', false, 'notifications play a sound, true or false'),
  stringSetting('terminal.font-family', DEFAULT_TERMINAL_FONT_FAMILY, 'a font list (CSS font-family)', 'a font list', 'terminal font list (CSS font-family)'),
  integerSetting(
    'terminal.font-size',
    TERMINAL_FONT_SIZE.min,
    TERMINAL_FONT_SIZE.max,
    'px',
    TERMINAL_FONT_SIZE.default,
    `terminal text, ${TERMINAL_FONT_SIZE.min}–${TERMINAL_FONT_SIZE.max} px`,
  ),
  stringSetting(
    'terminal.theme',
    'dark',
    'dark, light or the name of a theme file in themes/ (letters, digits, _ and -)',
    'dark, light or a theme file',
    'dark, light or <name> of themes/<name>.json',
    THEME_NAME,
  ),
  // Syntax only: whether the shell exists is known when a session starts (the file may be shared between OSes).
  stringSetting(
    'terminal.shell',
    'default',
    "default, pwsh, powershell, cmd, git-bash, wsl, or a shell's path or command line",
    'a choice (pwsh, cmd, …) or a path or command line',
    "shell of new sessions: default, pwsh, powershell, cmd, git-bash, wsl, or a shell's path or command line",
  ),
];

/** The defaults of every setting. */
export function defaultSettings(): AppSettings {
  const values: Sections = {};
  for (const spec of SETTINGS) values[spec.path[0]] ??= {};
  for (const spec of SETTINGS) spec.apply(values as unknown as AppSettings, spec.default);
  return values as unknown as AppSettings;
}

/** The settings file's name, as the messages name it. */
export const SETTINGS_FILE = 'settings.yaml';

/** The list of the user's own commands in the file: no setting of `SETTINGS` (`user-commands.ts` checks it). */
export const COMMANDS_KEY = 'commands';

/** The end of `setSettingInText`'s refusals: the file is left as it was. */
export const SETTINGS_UNCHANGED = `${SETTINGS_FILE} was not changed`;

const DEFAULTS_USED = 'the defaults are used';

// The messages about the whole file or a section, built here for `parseSettings` and
// `setSettingInText` and recognised here for the settings window, so their wording lives in one
// place.

/** `parseSettings`' problem for a file it cannot use at all (does not parse, not a map, unreadable). */
export function fileDefaultsProblem(problem: string): string {
  return `${SETTINGS_FILE}: ${problem}; ${DEFAULTS_USED}`;
}

/** `parseSettings`' problem for a section that is not a map. */
export function sectionDefaultsProblem(section: string): string {
  return `${SETTINGS_FILE}: ${section} must be a map of settings; its defaults are used`;
}

/**
 * Whether a problem of `parseSettings` makes `setSettingInText` refuse every write of a setting of
 * `section`: the file's defaults are used, or that section's.
 */
export function problemRefusesWrites(problem: string, section: string): boolean {
  return (problem.startsWith(`${SETTINGS_FILE}: `) && problem.endsWith(`; ${DEFAULTS_USED}`)) || problem === sectionDefaultsProblem(section);
}

/** `setSettingInText`'s refusal for a file whose YAML does not parse. */
export function unparsedRefusal(problem: string): string {
  return `${SETTINGS_FILE} does not parse: ${problem}; ${SETTINGS_UNCHANGED}`;
}

/** `setSettingInText`'s refusal for a file that is not a map. */
export function rootRefusal(): string {
  return `${SETTINGS_FILE}: the file is not a map of settings; ${SETTINGS_UNCHANGED}`;
}

/** `setSettingInText`'s refusal for a section that is not a map. */
export function sectionRefusal(section: string): string {
  return `${SETTINGS_FILE}: ${section} is not a map of settings; ${SETTINGS_UNCHANGED}`;
}

/**
 * Whether a refusal of `setSettingInText` is about the file rather than the value: one of the
 * three above (not its refusal of a value shared through a YAML anchor, which is about the setting).
 */
export function isFileRefusal(message: string): boolean {
  const end = `; ${SETTINGS_UNCHANGED}`;
  if (!message.endsWith(end)) return false;
  if (message.startsWith(`${SETTINGS_FILE} does not parse: `) || message === rootRefusal()) return true;
  const start = `${SETTINGS_FILE}: `;
  const tail = ` is not a map of settings${end}`;
  if (!message.startsWith(start) || !message.endsWith(tail)) return false;
  return /^[\w-]+$/.test(message.slice(start.length, -tail.length)); // a section's name: `sectionRefusal`
}
