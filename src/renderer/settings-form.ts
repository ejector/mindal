// The settings window's form: its groups and fields (one per setting of `SETTINGS`), a value as a
// field shows it, a field's input as the text `app.setSetting` takes (the CLI's text form), the
// file's problems by field, and the theme list. No DOM: `settings-page.ts` draws it.
import { NOTIFY_STATUSES, SETTINGS, type SettingSpec, type SettingValue } from '../core/settings-table';
import type { SettingsProblem } from '../core/types';

/**
 * A field's control: a number field, a text field (a list as `a, b`), a colour picker with a hex
 * field, a checkbox, one checkbox per notification status, or the theme list.
 */
export type FieldKind = 'number' | 'text' | 'color' | 'checkbox' | 'statuses' | 'theme';

export interface FormField {
  key: string;
  label: string;
  kind: FieldKind;
  /** What the setting does. */
  description: string;
  /** What the value may be, in short (`20–48 px`), or null where the control says it. */
  range: string | null;
  spec: SettingSpec;
}

export interface FormGroup {
  title: string;
  fields: FormField[];
}

/** What a field takes from the page: the text of a field, a checkbox's state, or the checked statuses. */
export type FieldInput = string | boolean | readonly string[];

function spec(key: string): SettingSpec {
  const found = SETTINGS.find((s) => s.key === key);
  if (!found) throw new Error(`No setting ${key}`);
  return found;
}

function field(key: string, kind: FieldKind, label: string, description: string, range: 'spec' | null = null): FormField {
  const s = spec(key);
  return { key, label, kind, description, range: range === 'spec' ? s.range : null, spec: s };
}

/** The groups in the order the window shows them, each setting once. */
export const SETTINGS_FORM: readonly FormGroup[] = [
  {
    title: 'Terminal',
    fields: [
      field('terminal.font-family', 'text', 'Font family', 'The terminal fonts, the first one installed is used (a CSS font-family list).'),
      field('terminal.font-size', 'number', 'Font size', 'The terminal text size. Zoom In and Zoom Out change it until it is set again.', 'spec'),
      field('terminal.theme', 'theme', 'Theme', 'The terminal colours: dark, light or a theme file themes/<name>.json in the data folder.'),
    ],
  },
  {
    title: 'Session bar',
    fields: [
      field('bar.height', 'number', 'Height', 'The height of the bar under the terminal.', 'spec'),
      field('bar.font-size', 'number', 'Text size', 'The size of the bar text.', 'spec'),
      field('bar.color', 'color', 'Text colour', 'The colour of the bar text that has no colour of its own.', 'spec'),
    ],
  },
  {
    title: 'Notifications',
    fields: [
      field('notifications.statuses', 'statuses', 'Notify when a session becomes', 'A system notification while you are not looking at the session.'),
      field('notifications.sound', 'checkbox', 'Play a sound', 'Notifications play the system sound.'),
    ],
  },
  {
    title: 'Restore',
    fields: [
      field('restore.enabled', 'checkbox', 'Restart programs', 'Type the programs below again into their sessions after a restart.'),
      field('restore.commands', 'text', 'Programs to restart', 'Program names, separated by commas.'),
    ],
  },
];

/** The fields of every group, in order. */
export const FORM_FIELDS: readonly FormField[] = SETTINGS_FORM.flatMap((group) => group.fields);

/** The label of a notification status's checkbox. */
export const STATUS_LABELS: Record<(typeof NOTIFY_STATUSES)[number], string> = {
  blocked: 'Blocked (waiting for you)',
  done: 'Done',
};

/** `#rgb` as `#rrggbb` (what a colour picker takes); any other text as is. */
export function fullHex(color: string): string {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(color);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase() : color.toLowerCase();
}

/**
 * A value as its field shows it: a list as `a, b`, a colour as `#rrggbb` (the picker's form), a
 * boolean as `true` / `false`, the rest as text.
 */
export function fieldText(field: FormField, value: SettingValue): string {
  if (Array.isArray(value)) return value.join(', ');
  if (field.kind === 'color' && typeof value === 'string') return fullHex(value);
  return String(value);
}

/**
 * What a field sends to `app.setSetting`, in the CLI's text form: a number or a colour as typed,
 * a checkbox as `true` / `false`, a list's items joined by `,` (`''` for none), the checked
 * statuses in their order, the rest as typed.
 */
export function valueText(field: FormField, input: FieldInput): string {
  if (typeof input === 'boolean') return String(input);
  if (Array.isArray(input)) return NOTIFY_STATUSES.filter((status) => input.includes(status)).join(',');
  const text = input as string;
  if (Array.isArray(field.spec.default)) {
    return text
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '')
      .join(',');
  }
  return field.kind === 'number' || field.kind === 'color' ? text.trim() : text;
}

/** The file's problems: those about one setting by its key, the rest (`general`) about the file. */
export interface ProblemsByKey {
  general: string[];
  byKey: Map<string, string[]>;
}

export function problemsByKey(problems: readonly SettingsProblem[]): ProblemsByKey {
  const result: ProblemsByKey = { general: [], byKey: new Map() };
  for (const problem of problems) {
    if (problem.key === null || !FORM_FIELDS.some((f) => f.key === problem.key)) {
      result.general.push(problem.text);
      continue;
    }
    const list = result.byKey.get(problem.key) ?? [];
    list.push(problem.text);
    result.byKey.set(problem.key, list);
  }
  return result;
}

/**
 * Whether `app.setSetting` refused a value for the file rather than for the value: the file does
 * not parse, or it or its section is not a map (`setSettingInText`'s `…; settings.yaml was not
 * changed`). Any value is refused until the file is fixed.
 */
export function fileRefusal(message: string): boolean {
  return message.endsWith('settings.yaml was not changed');
}

/**
 * Whether a refusal is out of date: it was about the file, and none of the file's own problems
 * (`general`) still refuses writes, i.e. none says the file's or a section's defaults are used
 * because it does not parse or is not a map (`parseSettings`' `…; the defaults are used`).
 */
export function refusalOutdated(message: string, general: readonly string[]): boolean {
  return fileRefusal(message) && !general.some((text) => /\bdefaults are used$/.test(text));
}

export interface ThemeChoice {
  value: string;
  label: string;
}

/**
 * The theme list: `dark`, `light`, the theme files, and the current value when it names a file
 * that is not there (so the list shows what the file says).
 */
export function themeChoices(themes: readonly string[], current: string): ThemeChoice[] {
  const choices: ThemeChoice[] = [
    { value: 'dark', label: 'Dark' },
    { value: 'light', label: 'Light' },
    ...themes.map((name) => ({ value: name, label: name })),
  ];
  if (!choices.some((choice) => choice.value === current)) choices.push({ value: current, label: `${current} (missing)` });
  return choices;
}
