// App settings in `<data folder>/settings.yaml` (YAML). `SETTINGS` is the one table of settings:
// the default file, the checks, `mindal settings` and the skill's table follow it. The core creates
// the file with the defaults and comments at its first start, re-reads it when it changes and sends
// `settings.changed`; `mindal settings set` edits it in place, keeping its comments and unknown keys.
// Host-free: plain Node and the `yaml` package.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isAlias, isMap, isScalar, parseDocument, type Document } from 'yaml';
import { atomicWrite } from './atomic-write';
import { MindalError, type AppSettings, type SettingsState } from './types';

export const SETTINGS_FILE = 'settings.yaml';

/** A setting's value as it is kept. */
type SettingValue = number | string;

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

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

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
  const check = (value: unknown): string | undefined => (typeof value === 'string' && HEX_COLOR.test(value) ? value.toLowerCase() : undefined);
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

/** A value as YAML source: a number as is, a string double-quoted (`#` would start a comment). */
function yamlSource(value: SettingValue): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value);
}

/** The column the default file's comments start at (at least two spaces after the value). */
const COMMENT_COLUMN = 18;

function defaultSettingsText(): string {
  const lines = ['# Mindal settings. Saved changes apply at once.'];
  const sections = [...new Set(SETTINGS.map((s) => s.path[0]))];
  for (const section of sections) {
    lines.push(`${section}:`);
    for (const spec of SETTINGS.filter((s) => s.path[0] === section)) {
      const line = `  ${spec.path[1]}: ${yamlSource(spec.default)}`;
      lines.push(`${line.padEnd(Math.max(COMMENT_COLUMN, line.length + 2))}# ${spec.comment}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** The file Mindal writes at its first start: every setting with its default and a comment. */
export const DEFAULT_SETTINGS_TEXT: string = defaultSettingsText();

export function settingsPath(dataDir: string): string {
  return join(dataDir, SETTINGS_FILE);
}

/** The first line of a YAML error (`Map keys must be unique at line 3, column 3`), without the snippet. */
function yamlProblem(message: string): string {
  return (message.split('\n')[0] ?? message).replace(/:\s*$/, '');
}

function parseYaml(text: string): Document.Parsed {
  return parseDocument(text, { prettyErrors: true, uniqueKeys: true });
}

function keyName(key: unknown): string {
  return isScalar(key) ? String(key.value) : String(key);
}

/**
 * The settings in a file's text. Broken YAML, a root or section that is not a map, an unknown key
 * or a wrong value each give an error naming the file and the problem; a wrong value gives that
 * setting's default, broken YAML all the defaults. An empty file is all defaults.
 */
export function parseSettings(text: string): SettingsState {
  const values = defaultSettings();
  const errors: string[] = [];
  const doc = parseYaml(text);
  if (doc.errors.length > 0) {
    for (const error of doc.errors) errors.push(`${SETTINGS_FILE}: ${yamlProblem(error.message)}; the defaults are used`);
    return { values, errors };
  }
  const root = doc.contents;
  if (root === null || (isScalar(root) && root.value === null)) return { values, errors };
  if (!isMap(root)) {
    errors.push(`${SETTINGS_FILE}: the file must be a map of settings (like "bar:"); the defaults are used`);
    return { values, errors };
  }
  const sections = new Set(SETTINGS.map((s) => s.path[0]));
  for (const pair of root.items) {
    const section = keyName(pair.key);
    if (!sections.has(section)) {
      errors.push(`${SETTINGS_FILE}: unknown setting ${section}`);
      continue;
    }
    const body = pair.value;
    if (body === null || (isScalar(body) && body.value === null)) continue;
    if (!isMap(body)) {
      errors.push(`${SETTINGS_FILE}: ${section} must be a map of settings; its defaults are used`);
      continue;
    }
    for (const item of body.items) {
      const key = `${section}.${keyName(item.key)}`;
      const spec = SETTINGS.find((s) => s.key === key);
      if (!spec) {
        errors.push(`${SETTINGS_FILE}: unknown setting ${key}`);
        continue;
      }
      // An alias (`font-size: *h`) reads as the anchored value.
      const node = isAlias(item.value) ? item.value.resolve(doc) : item.value;
      const raw = isScalar(node) ? node.value : node;
      const value = spec.check(raw);
      if (value === undefined) {
        errors.push(`${SETTINGS_FILE}: ${key} must be ${spec.allowed}; ${String(spec.default)} is used`);
        continue;
      }
      spec.apply(values, value);
    }
  }
  return { values, errors };
}

/**
 * The file's text, or null when there is none. A file that is not a regular file (a FIFO would
 * block the read) throws.
 */
export function readSettingsText(dataDir: string): string | null {
  const path = settingsPath(dataDir);
  let fd: number;
  try {
    // Non-blocking: opening a FIFO without a writer would wait; the type is checked on the open file.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** The settings in use: the file's, the defaults without a file, the defaults and an error when it cannot be read. */
export function readSettings(dataDir: string): SettingsState {
  try {
    const text = readSettingsText(dataDir);
    return text === null ? { values: defaultSettings(), errors: [] } : parseSettings(text);
  } catch (error) {
    return { values: defaultSettings(), errors: [`${SETTINGS_FILE}: ${(error as Error).message}; the defaults are used`] };
  }
}

/** Writes the default file when there is none (the first start); true when it wrote it. */
export function ensureSettingsFile(dataDir: string): boolean {
  const path = settingsPath(dataDir);
  try {
    statSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  atomicWrite(linkTarget(path), DEFAULT_SETTINGS_TEXT, 0o644);
  return true;
}

/**
 * The file a write to `path` must replace: the target of a symbolic link (or a chain of them),
 * also one that is not there yet, so that `atomicWrite`'s rename replaces the linked file, not
 * the link (a `settings.yaml` kept in a dotfiles repository stays linked). `path` itself when
 * it is no link.
 */
export function linkTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Missing, or a dangling link: follow the links by hand to the name that is not there.
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    let target: string;
    try {
      if (!lstatSync(current).isSymbolicLink()) return current;
      target = readlinkSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return current;
      throw error;
    }
    current = resolve(realpathSync(dirname(current)), target);
  }
  throw new Error(`${path}: too many symbolic links`);
}

/** The setting with this key; an unknown key is an `invalid_params` error listing the keys. */
export function settingSpec(key: string): SettingSpec {
  const spec = SETTINGS.find((s) => s.key === key);
  if (!spec) throw new MindalError('invalid_params', `Unknown setting: ${key} (the settings are ${SETTINGS.map((s) => s.key).join(', ')})`);
  return spec;
}

/**
 * `text` with one setting changed, its comments, layout and other keys kept. Throws
 * `MindalError('invalid_params')` for an unknown key or a wrong value, and for a file whose YAML
 * does not parse or whose root or section is not a map (naming the file and the problem): such a
 * file is not touched.
 */
export function setSettingInText(text: string, key: string, valueText: string): string {
  const spec = settingSpec(key);
  const value = spec.fromText(valueText);
  if (value === undefined) throw new MindalError('invalid_params', `${key} must be ${spec.allowed}: ${valueText}`);
  const unchanged = `${SETTINGS_FILE} was not changed`;
  const doc = parseYaml(text);
  if (doc.errors.length > 0) {
    throw new MindalError('invalid_params', `${SETTINGS_FILE} does not parse: ${yamlProblem(doc.errors[0]!.message)}; ${unchanged}`);
  }
  const root = doc.contents;
  const emptyRoot = root === null || (isScalar(root) && root.value === null);
  if (!emptyRoot && !isMap(root)) throw new MindalError('invalid_params', `${SETTINGS_FILE}: the file is not a map of settings; ${unchanged}`);
  const [section, name] = spec.path;
  const body: unknown = isMap(root) ? root.get(section, true) : undefined;
  const emptyBody = body === undefined || body === null || (isScalar(body) && body.value === null);
  if (!emptyBody && !isMap(body)) throw new MindalError('invalid_params', `${SETTINGS_FILE}: ${section} is not a map of settings; ${unchanged}`);

  // A value already there: its source is replaced in the text, so everything around it (the
  // comment's column too) stays as it was.
  const node: unknown = isMap(body) ? body.get(name, true) : undefined;
  if (isScalar(node) && node.range) {
    const [start, end] = node.range;
    const spliced = text.slice(0, start) + keepCommentColumn(yamlSource(value), end - start, text.slice(end));
    if (readsBack(spliced, spec, value)) return othersKept(text, spliced, spec, unchanged);
  }
  // `bar:` without settings: a map takes the empty value's place.
  if (emptyBody && isMap(root) && root.has(section)) doc.setIn([section], doc.createNode({}));
  doc.setIn([section, name], value);
  const edited = doc.toString();
  if (!readsBack(edited, spec, value)) throw new MindalError('internal', `${SETTINGS_FILE}: ${key} could not be written; ${unchanged}`);
  return othersKept(text, edited, spec, unchanged);
}

/**
 * `edited` when every setting but `spec`'s reads as in `text`; otherwise an `invalid_params`
 * error: the value is shared with another setting (a YAML anchor and its alias), which an edit of
 * one value would change too.
 */
function othersKept(text: string, edited: string, spec: SettingSpec, unchanged: string): string {
  const before = parseSettings(text).values;
  const after = parseSettings(edited).values;
  const changed = SETTINGS.filter((other) => other !== spec && other.get(before) !== other.get(after));
  if (changed.length > 0) {
    const keys = changed.map((other) => other.key).join(', ');
    throw new MindalError('invalid_params', `${SETTINGS_FILE}: ${spec.key} shares its value with ${keys} (a YAML anchor); edit the file by hand; ${unchanged}`);
  }
  return edited;
}

/**
 * `source` for a value `oldLength` long followed by `rest`: a comment after it on the same line
 * keeps its column where the spaces before it allow (one space is always kept).
 */
function keepCommentColumn(source: string, oldLength: number, rest: string): string {
  const gap = /^[ \t]+(?=#)/.exec(rest)?.[0];
  if (gap === undefined || gap.includes('\t')) return source + rest;
  const spaces = Math.max(1, gap.length + oldLength - source.length);
  return source + ' '.repeat(spaces) + rest.slice(gap.length);
}

/** Whether `text` parses and gives `value` for the setting. */
function readsBack(text: string, spec: SettingSpec, value: SettingValue): boolean {
  const doc = parseYaml(text);
  if (doc.errors.length > 0) return false;
  return spec.check(doc.getIn(spec.path)) === value;
}
