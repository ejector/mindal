// The table of app settings (`SETTINGS`: key, default, check, comment) and their defaults. No
// Node APIs and no YAML: the Model takes its default settings from here; `settings.ts` reads and
// writes the file.
import { isHexColor, type AppSettings } from './types';

/** A setting's value as it is kept. */
export type SettingValue = number | string;

export interface SettingSpec {
  /** The key in the file and on the command line: `<section>.<name>`. */
  key: string;
  /** The key's path in the YAML document. */
  path: [string, string];
  default: SettingValue;
  /** What the value may be, for messages: `a whole number from 20 to 48`. */
  allowed: string;
  /** The range in short, for `mindal settings`: `20–48 px`. */
  range: string;
  /** The comment after the key in the default file. */
  comment: string;
  /** The value from the file, checked (a hex colour lower-cased), or undefined when it is wrong. */
  check(value: unknown): SettingValue | undefined;
  /** The value given on the command line, checked, or undefined when it is wrong. */
  fromText(text: string): SettingValue | undefined;
  /** Puts a checked value into `values`. */
  apply(values: AppSettings, value: SettingValue): void;
  /** The value in use. */
  get(values: AppSettings): SettingValue;
}

function integerSetting(
  key: string,
  min: number,
  max: number,
  defaultValue: number,
  comment: string,
  field: (values: AppSettings) => { get(): number; set(v: number): void },
): SettingSpec {
  const check = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
  const [section, name] = key.split('.') as [string, string];
  return {
    key,
    path: [section, name],
    default: defaultValue,
    allowed: `a whole number from ${min} to ${max}`,
    range: `${min}–${max} px`,
    comment,
    check,
    fromText: (text) => (/^[+-]?\d+$/.test(text.trim()) ? check(Number(text.trim())) : undefined),
    apply: (values, value) => field(values).set(value as number),
    get: (values) => field(values).get(),
  };
}

function colorSetting(
  key: string,
  defaultValue: string,
  comment: string,
  field: (values: AppSettings) => { get(): string; set(v: string): void },
): SettingSpec {
  const check = (value: unknown): string | undefined => (isHexColor(value) ? value.toLowerCase() : undefined);
  const [section, name] = key.split('.') as [string, string];
  return {
    key,
    path: [section, name],
    default: defaultValue,
    allowed: 'a hex colour #rgb or #rrggbb (in quotes in the file: "#d4d4d4")',
    range: '#rgb or #rrggbb',
    comment,
    check,
    fromText: (text) => check(text.trim()),
    apply: (values, value) => field(values).set(value as string),
    get: (values) => field(values).get(),
  };
}

/** Every setting, in the order of the default file. */
export const SETTINGS: readonly SettingSpec[] = [
  integerSetting('bar.height', 20, 48, 28, 'session bar height, 20–48 px', (v) => ({ get: () => v.bar.height, set: (x) => (v.bar.height = x) })),
  integerSetting('bar.font-size', 9, 20, 12, 'session bar text, 9–20 px', (v) => ({ get: () => v.bar['font-size'], set: (x) => (v.bar['font-size'] = x) })),
  colorSetting('bar.color', '#d4d4d4', 'session bar text colour, #rgb or #rrggbb', (v) => ({ get: () => v.bar.color, set: (x) => (v.bar.color = x) })),
];

/** The defaults of every setting. */
export function defaultSettings(): AppSettings {
  const values: AppSettings = { bar: { height: 0, 'font-size': 0, color: '' } };
  for (const spec of SETTINGS) spec.apply(values, spec.default);
  return values;
}
