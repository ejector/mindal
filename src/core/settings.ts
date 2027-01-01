// App settings in `<data folder>/settings.yaml` (YAML). `SETTINGS` (in `settings-table.ts`) is the
// one table of settings: the default file, the checks, `mindal settings` and the skill's table
// follow it. The core creates the file with the defaults and comments at its first start, re-reads
// it when it changes and sends `settings.changed`; `writeSetting` edits it in place for `mindal
// settings set` and the settings window, keeping its comments and unknown keys. The user's own
// commands (`commands`, a list) are no setting of the table: `user-commands.ts` checks them, and
// nothing here writes them.
// Host-free: plain Node and the `yaml` package.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isAlias, isMap, isNode, isScalar, isSeq, parse, parseDocument, type Document, type Pair, type YAMLMap } from 'yaml';
import { atomicWrite } from './atomic-write';
import {
  COMMANDS_KEY,
  defaultSettings,
  fileDefaultsProblem,
  rootRefusal,
  sameValue,
  sectionDefaultsProblem,
  sectionRefusal,
  SETTINGS,
  SETTINGS_FILE,
  SETTINGS_UNCHANGED,
  showValue,
  THEME_NAME,
  unparsedRefusal,
  type SettingSpec,
  type SettingValue,
} from './settings-table';
import { builtInTheme, DARK_THEME, parseThemeFile } from './terminal-theme';
import { MindalError, type AppSettings, type SettingsProblem, type SettingsState } from './types';
import { exampleCommandKey, userCommands, type CommandEntry } from './user-commands';

// `parseSettings` writes a wrong value's problem through `wrongValuePrefix` and `withTerminalTheme`
// a theme file's through `themeFileShown`; `settingsProblems` tells which setting each is about by
// the same helpers.

export { defaultSettings, SETTINGS, SETTINGS_FILE, type SettingSpec } from './settings-table';
export type { SettingsProblem } from './types';

/** The folder of the theme files `terminal.theme` names (`<data folder>/themes/<name>.json`). */
export const THEMES_FOLDER = 'themes';

/**
 * A value as YAML source: a number or a boolean as is, a list as a flow sequence (`[a, b]`), a
 * string quoted (`#` would start a comment): in single quotes when it holds double ones and
 * nothing else that needs escaping, else in double quotes.
 */
function yamlSource(value: SettingValue): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(listItemSource).join(', ')}]`;
  if (value.includes('"') && !/['\\\x00-\x1f\x7f]/.test(value)) return `'${value}'`;
  return JSON.stringify(value);
}

/** A list item as YAML source: plain when it reads back as the same string inside `[…]`, else double-quoted. */
function listItemSource(item: string): string {
  try {
    // Silent: an item such as `!foo` (an unknown tag) would print a YAMLWarning to stderr.
    const back: unknown = parse(`[${item}]`, { logLevel: 'silent' });
    if (Array.isArray(back) && back.length === 1 && back[0] === item) return item;
  } catch {
    // Not plain YAML: quoted below.
  }
  return JSON.stringify(item);
}

/** The column the default file's comments start at (at least two spaces after the value). */
const COMMENT_COLUMN = 18;

/** The end of the default file: an example of `commands`, commented out, whose key is free on `platform`. */
function commandsExample(platform: string): string[] {
  return [
    'Your own commands: programs that open over the selected session, by a key or in the Commands menu.',
    `${COMMANDS_KEY}:`,
    '  - name: Lazygit',
    `    key: ${exampleCommandKey(platform)}`,
    '    run: lazygit',
    '  - name: Tests',
    '    run: npm test',
    '    wait: true  # keep the output until a key is pressed',
  ].map((line) => `# ${line}`);
}

/** The default file's text on `platform`. */
export function defaultSettingsText(platform: string): string {
  const lines = ['# Mindal settings. Saved changes apply at once.'];
  const sections = [...new Set(SETTINGS.map((s) => s.path[0]))];
  for (const section of sections) {
    lines.push(`${section}:`);
    for (const spec of SETTINGS.filter((s) => s.path[0] === section)) {
      const line = `  ${spec.path[1]}: ${yamlSource(spec.default)}`;
      lines.push(`${line.padEnd(Math.max(COMMENT_COLUMN, line.length + 2))}# ${spec.comment}`);
    }
  }
  lines.push(...commandsExample(platform));
  return `${lines.join('\n')}\n`;
}

/** The file Mindal writes at its first start: every setting with its default and a comment, and an example of `commands`. */
export const DEFAULT_SETTINGS_TEXT: string = defaultSettingsText(process.platform);

export function settingsPath(dataDir: string): string {
  return join(dataDir, SETTINGS_FILE);
}

/** The start of the problem a wrong value of `spec` in the file gives (its default follows). */
function wrongValuePrefix(spec: SettingSpec): string {
  return `${SETTINGS_FILE}: ${spec.key} must be ${spec.allowed}; `;
}

/** A theme file as its problems name it: `themes/<file>`. */
function themeFileShown(file: string): string {
  return `${THEMES_FOLDER}/${file}`;
}

/**
 * The state's problems with the setting each is about: a wrong value its key, a theme file's
 * problem `terminal.theme`, the rest (broken YAML, an unknown key, a root or section that is not
 * a map, a mistake in `commands`, an unreadable file) null.
 */
export function settingsProblems(state: SettingsState): SettingsProblem[] {
  return state.errors.map((text) => {
    if (text.startsWith(themeFileShown(''))) return { key: 'terminal.theme', text };
    const spec = SETTINGS.find((s) => text.startsWith(wrongValuePrefix(s)));
    return { key: spec?.key ?? null, text };
  });
}

/** The first line of a YAML error (`Map keys must be unique at line 3, column 3`), without the snippet. */
function yamlProblem(message: string): string {
  return (message.split('\n')[0] ?? message).replace(/:\s*$/, '');
}

function parseYaml(text: string): Document.Parsed {
  return parseDocument(text, { prettyErrors: true, uniqueKeys: true });
}

/** What a sequence's item that is not a scalar reads as: no check takes it. */
const NOT_A_SCALAR = Symbol('not a scalar');

/**
 * A node's plain value for a setting's check: a scalar's value, a sequence as an array of its
 * items' scalar values, an alias as the node it names; anything else (a map) as the node itself,
 * which no check takes. Aliases are followed one level and a sequence's items are never expanded
 * (an item that is not a scalar reads as `NOT_A_SCALAR`), so nested anchors (a "billion laughs"
 * file) and a sequence that holds an alias to itself (`&a [*a]`) cost nothing.
 */
function plainValue(doc: Document.Parsed, node: unknown): unknown {
  const target = isAlias(node) ? node.resolve(doc) : node;
  if (isScalar(target)) return target.value;
  if (isSeq(target)) {
    return target.items.map((item) => {
      const value = isAlias(item) ? item.resolve(doc) : item;
      return isScalar(value) ? value.value : NOT_A_SCALAR;
    });
  }
  return target;
}

function keyName(key: unknown): string {
  return isScalar(key) ? String(key.value) : String(key);
}

/**
 * The settings in a file's text. Broken YAML, a root or section that is not a map, an unknown key
 * or a wrong value each give an error naming the file and the problem; a wrong value gives that
 * setting's default, broken YAML all the defaults. An empty file is all defaults. The terminal
 * theme is the built-in one `terminal.theme` names, else `dark` (`withTerminalTheme` reads a theme
 * file). The keys of `commands` are checked for `platform`.
 */
export function parseSettings(text: string, platform: string = process.platform): SettingsState {
  const state = parseSettingsValues(text, platform);
  return { ...state, terminalTheme: { ...(builtInTheme(state.values.terminal.theme) ?? DARK_THEME) } };
}

/**
 * The entries of `commands` as plain values, or null when it is no list; an entry that is no map
 * is null. An alias is followed one level, as `plainValue` does.
 */
function commandEntries(doc: Document.Parsed, node: unknown): CommandEntry[] | null {
  const resolved = (item: unknown): unknown => (isAlias(item) ? item.resolve(doc) : item);
  const list = resolved(node);
  // An alias without its anchor.
  if (list === undefined && isAlias(node)) return null;
  if (list === undefined || list === null || (isScalar(list) && list.value === null)) return [];
  if (!isSeq(list)) return null;
  return list.items.map((item) => {
    const entry = resolved(item);
    return isMap(entry) ? new Map(entry.items.map((pair) => [keyName(pair.key), plainValue(doc, pair.value)])) : null;
  });
}

function parseSettingsValues(text: string, platform: string): Omit<SettingsState, 'terminalTheme'> {
  const values = defaultSettings();
  const errors: string[] = [];
  let commands: SettingsState['commands'] = [];
  const doc = parseYaml(text);
  if (doc.errors.length > 0) {
    for (const error of doc.errors) errors.push(fileDefaultsProblem(yamlProblem(error.message)));
    return { values, errors, commands };
  }
  const root = doc.contents;
  if (root === null || (isScalar(root) && root.value === null)) return { values, errors, commands };
  if (!isMap(root)) {
    errors.push(fileDefaultsProblem('the file must be a map of settings (like "bar:")'));
    return { values, errors, commands };
  }
  const sections = new Set(SETTINGS.map((s) => s.path[0]));
  for (const pair of root.items) {
    const section = keyName(pair.key);
    if (section === COMMANDS_KEY) {
      const checked = userCommands(commandEntries(doc, pair.value), platform);
      commands = checked.commands;
      errors.push(...checked.problems);
      continue;
    }
    if (!sections.has(section)) {
      errors.push(`${SETTINGS_FILE}: unknown setting ${section}`);
      continue;
    }
    const body = pair.value;
    if (body === null || (isScalar(body) && body.value === null)) continue;
    if (!isMap(body)) {
      errors.push(sectionDefaultsProblem(section));
      continue;
    }
    for (const item of body.items) {
      const key = `${section}.${keyName(item.key)}`;
      const spec = SETTINGS.find((s) => s.key === key);
      if (!spec) {
        errors.push(`${SETTINGS_FILE}: unknown setting ${key}`);
        continue;
      }
      // An alias (`font-size: *h`) reads as the anchored value; a sequence as an array.
      const value = spec.check(plainValue(doc, item.value));
      if (value === undefined) {
        errors.push(`${wrongValuePrefix(spec)}${showValue(spec.default)} is used`);
        continue;
      }
      spec.apply(values, value);
    }
  }
  return { values, errors, commands };
}

/**
 * The file's text, or null when there is none. A file that is not a regular file (a FIFO would
 * block the read) throws.
 */
export function readSettingsText(dataDir: string): string | null {
  return readRegularFile(settingsPath(dataDir));
}

/** `readSettingsText`, with a read failure's message prefixed by the file's path. */
export function readSettingsFileOrThrow(dataDir: string): string | null {
  try {
    return readSettingsText(dataDir);
  } catch (error) {
    throw new Error(`${settingsPath(dataDir)}: ${(error as Error).message}`);
  }
}

/** A regular file's text, or null when there is none; anything else (a FIFO, a folder) throws. */
function readRegularFile(path: string): string | null {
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

/**
 * Whether the user turned restore off: the file parses as YAML and its `restore` map holds
 * `enabled` set to the boolean `false`. Anything else (no file, an unreadable or broken file, no
 * `restore` map, no `enabled` key, a misspelt key such as `enable`, a wrong value such as `yes`)
 * is no such choice, even though `restore.enabled` reads as its default, false: restore lines must
 * not be dropped for a typo. Other keys' problems do not matter.
 */
export function restoreTurnedOff(text: string | null): boolean {
  if (text === null) return false;
  const doc = parseYaml(text);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return false;
  const restore = plainValue(doc, doc.contents.get('restore', true));
  if (!isMap(restore)) return false;
  return plainValue(doc, restore.get('enabled', true)) === false;
}

/**
 * The settings in use (`state`: the file's, the defaults without a file, the defaults and an error
 * when it cannot be read; the theme file read) and whether the file turns restore off
 * (`restoreTurnedOff`).
 */
export function readSettingsChoice(dataDir: string): { state: SettingsState; restoreOff: boolean } {
  let state: SettingsState;
  let restoreOff = false;
  try {
    const text = readSettingsText(dataDir);
    state = parseSettings(text ?? '');
    restoreOff = restoreTurnedOff(text);
  } catch (error) {
    state = { ...parseSettings(''), errors: [fileDefaultsProblem((error as Error).message)] };
  }
  return { state: withTerminalTheme(dataDir, state), restoreOff };
}

/** The theme file `terminal.theme` names (`<name>.json` in `themes/`), or null for a built-in theme. */
export function themeFileName(values: AppSettings): string | null {
  return builtInTheme(values.terminal.theme) ? null : `${values.terminal.theme}.json`;
}

/**
 * The settings with the theme file `terminal.theme` names read (a built-in theme needs none): its
 * colours, or `dark` and a problem when the file is missing, unreadable or not a JSON object; the
 * file's other problems (an unknown key, a wrong colour) join the errors.
 */
export function withTerminalTheme(dataDir: string, state: SettingsState): SettingsState {
  const file = themeFileName(state.values);
  if (file === null) return state;
  const shown = themeFileShown(file);
  const fallback = (problem: string): SettingsState => ({
    ...state,
    errors: [...state.errors, `${shown}: ${problem}; the dark theme is used`],
    terminalTheme: { ...DARK_THEME },
  });
  let text: string | null;
  try {
    text = readRegularFile(join(dataDir, THEMES_FOLDER, file));
  } catch (error) {
    return fallback((error as Error).message);
  }
  if (text === null) return fallback(`not found (terminal.theme is ${state.values.terminal.theme})`);
  const parsed = parseThemeFile(text);
  if (parsed.theme === null) return fallback(parsed.errors.join(', '));
  return { ...state, errors: [...state.errors, ...parsed.errors.map((e) => `${shown}: ${e}`)], terminalTheme: parsed.theme };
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

/** A file's permission bits, or undefined when it does not exist. */
function fileMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

/**
 * Writes one setting into the file, as `mindal settings set` and the settings window do: the
 * file's text (the default file when there is none) with the value changed (`setSettingInText`,
 * comments and other keys kept), written atomically through a symbolic link (the link stays) with
 * the file's mode (0o644 for a new file); the data folder is created. Returns the settings the
 * new text gives, the theme file read. Throws `MindalError('invalid_params')` as
 * `setSettingInText` does (the file is not touched) and an error naming the file when it cannot
 * be read.
 */
export function writeSetting(dataDir: string, key: string, valueText: string): SettingsState {
  const path = settingsPath(dataDir);
  const text = readSettingsFileOrThrow(dataDir);
  const edited = setSettingInText(text ?? DEFAULT_SETTINGS_TEXT, key, valueText);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  atomicWrite(linkTarget(path), edited, fileMode(path) ?? 0o644);
  return withTerminalTheme(dataDir, parseSettings(edited));
}

/**
 * The theme files `terminal.theme` can name: the names of `themes/<name>.json` (files, or links to
 * files) whose name it accepts and that no built-in theme shadows, sorted regardless of case. No folder, or one that
 * cannot be read, gives none.
 */
export function themeNames(dataDir: string): string[] {
  const folder = join(dataDir, THEMES_FOLDER);
  let entries: string[];
  try {
    entries = readdirSync(folder);
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const name = entry.slice(0, -'.json'.length);
    if (!THEME_NAME.test(name) || builtInTheme(name)) continue;
    try {
      if (!statSync(join(folder, entry)).isFile()) continue;
    } catch {
      continue;
    }
    names.push(name);
  }
  return names.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0));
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
 * `text` with one setting changed, every other byte kept: only the value's own text is replaced, or
 * a line is added for a missing key or section (`textEdits`). Only a layout for which that does not
 * work is written anew from the document, which keeps comments and other keys but not their exact
 * spacing; a file with `commands` is refused then. Throws `MindalError('invalid_params')` for an
 * unknown key or a wrong value, and for a file whose YAML does not parse or whose root or section is
 * not a map (naming the file and the problem): such a file is not touched.
 */
export function setSettingInText(text: string, key: string, valueText: string): string {
  const spec = settingSpec(key);
  const value = spec.fromText(valueText);
  if (value === undefined) throw new MindalError('invalid_params', `${key} must be ${spec.allowedText ?? spec.allowed}: ${valueText}`);
  const doc = parseYaml(text);
  if (doc.errors.length > 0) {
    throw new MindalError('invalid_params', unparsedRefusal(yamlProblem(doc.errors[0]!.message)));
  }
  const root: unknown = doc.contents;
  if (!isEmpty(root) && !isMap(root)) throw new MindalError('invalid_params', rootRefusal());
  const [section, name] = spec.path;
  const body: unknown = isMap(root) ? root.get(section, true) : undefined;
  if (!isEmpty(body) && !isMap(body)) throw new MindalError('invalid_params', sectionRefusal(section));

  for (const edited of textEdits(text, isMap(root) ? root : null, spec, value)) {
    if (readsBack(edited, spec, value)) return othersKept(text, edited, spec);
  }
  if (isMap(root) && root.has(COMMANDS_KEY)) {
    throw new MindalError('invalid_params', `${SETTINGS_FILE}: ${key} cannot be changed without rewriting ${COMMANDS_KEY}; edit the file by hand; ${SETTINGS_UNCHANGED}`);
  }
  // `bar:` without settings: a map takes the empty value's place.
  if (isEmpty(body) && isMap(root) && root.has(section)) doc.setIn([section], doc.createNode({}));
  // A list is written as a flow sequence, like the default file's.
  doc.setIn([section, name], Array.isArray(value) ? doc.createNode(value, { flow: true }) : value);
  // No padding inside brackets: `[blocked]`, as the default file and a spliced value write it.
  const edited = doc.toString({ flowCollectionPadding: false });
  if (!readsBack(edited, spec, value)) throw new MindalError('internal', `${SETTINGS_FILE}: ${key} could not be written; ${SETTINGS_UNCHANGED}`);
  return othersKept(text, edited, spec);
}

/** Whether a node holds nothing: not there, or null. */
function isEmpty(node: unknown): boolean {
  return node === undefined || node === null || (isScalar(node) && node.value === null);
}

/** A node's own text in the file, `[start, end)`; null when it has none (a missing or empty value). */
function sourceRange(node: unknown): [number, number] | null {
  if (!isNode(node) || !node.range || node.range[0] === node.range[1]) return null;
  return [node.range[0], node.range[1]];
}

/**
 * The ways to change a setting by touching nothing but its own text, the best first; the caller
 * takes the first that reads back. `root`: the file's map, or null for a file without settings.
 */
function* textEdits(text: string, root: YAMLMap | null, spec: SettingSpec, value: SettingValue): Generator<string> {
  const [section, name] = spec.path;
  const source = yamlSource(value);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const find = (map: YAMLMap, key: string): Pair | undefined => map.items.find((pair) => keyName(pair.key) === key);
  const keyRange = (pair: Pair): [number, number] => sourceRange(pair.key) ?? [0, 0];
  /** Right after the `:` of a pair; null when it has none (`{a, b}`). */
  const afterColon = (pair: Pair): number | null => {
    const colon = /^\s*:/.exec(text.slice(keyRange(pair)[1]));
    return colon ? keyRange(pair)[1] + colon[0].length : null;
  };
  const pairEnd = (pair: Pair): number => (sourceRange(pair.value) ?? keyRange(pair))[1];
  /** What stands before a pair's key on its line (without a byte order mark); null when that is more than an indentation. */
  const indentOf = (pair: Pair): string | null => {
    const start = keyRange(pair)[0];
    const before = text.slice(text.lastIndexOf('\n', start - 1) + 1, start).replace(/^\uFEFF/, '');
    return start === 0 || /^ *$/.test(before) ? before : null;
  };
  /** `from` with `lines` added below the line that `at` is in (a block's end is the start of the next line already). */
  const below = (from: string, at: number, lines: string[]): string => {
    const added = lines.map((line) => line + eol).join('');
    if (at > 0 && from[at - 1] === '\n') return from.slice(0, at) + added + from.slice(at);
    const end = from.indexOf('\n', at);
    return end < 0 ? from + (from === '' ? '' : eol) + added : from.slice(0, end + 1) + added + from.slice(end + 1);
  };
  /** A pair added to a map in braces. */
  const intoFlow = (map: YAMLMap, added: string): string => {
    const last = map.items.at(-1);
    const at = last ? pairEnd(last) : map.range![0] + 1;
    return text.slice(0, at) + (last ? ', ' : '') + added + text.slice(at);
  };
  /** `replacement` in the place of a pair's value. */
  const replaceValue = (pair: Pair, replacement: string): string | null => {
    const colon = afterColon(pair);
    const range = sourceRange(pair.value);
    if (range === null) return colon === null ? null : text.slice(0, colon) + keepCommentColumn(` ${replacement}`, 0, text.slice(colon));
    let [start, end] = range;
    // A block's text ends with its line: the line break stays.
    const lineEnd = /\r?\n$/.exec(text.slice(start, end));
    if (lineEnd) end -= lineEnd[0].length;
    // A block list begins on a line of its own: the value goes beside its key, before the comments there.
    let comments = '';
    const between = colon === null ? '' : text.slice(colon, start);
    if (colon !== null && /^(?:[ \t]*(?:#[^\n]*)?\r?\n)+[ \t]*$/.test(between)) {
      if (between.trim() !== '') comments = between.replace(/\r?\n[ \t]*$/, '');
      start = colon;
      replacement = ` ${replacement}`;
    }
    const oldLength = comments !== '' ? 0 : text.slice(start, end).includes('\n') ? replacement.length : end - start;
    return text.slice(0, start) + keepCommentColumn(replacement, oldLength, comments + text.slice(end));
  };

  const parent = root ? find(root, section) : undefined;
  if (root && parent) {
    const body = parent.value;
    const pair = isMap(body) ? find(body, name) : undefined;
    if (pair) {
      const edited = replaceValue(pair, source);
      if (edited !== null) yield edited;
    } else if (isMap(body) && body.flow) {
      yield intoFlow(body, `${name}: ${source}`);
    } else if (isMap(body)) {
      const indent = indentOf(body.items[0]!);
      if (indent !== null) yield below(text, pairEnd(body.items.at(-1)!), [`${indent}${name}: ${source}`]);
    } else if (root.flow) {
      const edited = replaceValue(parent, `{${name}: ${source}}`);
      if (edited !== null) yield edited;
    } else {
      // `bar:` without settings, or with `~`, which goes.
      const colon = afterColon(parent);
      const indent = indentOf(parent);
      if (colon === null || indent === null) return;
      const emptied = text.slice(0, colon) + text.slice(sourceRange(body)?.[1] ?? colon);
      yield below(emptied, colon, [`${indent}  ${name}: ${source}`]);
    }
    return;
  }
  if (root?.flow) {
    yield intoFlow(root, `${section}: {${name}: ${source}}`);
    return;
  }
  const first = root?.items[0];
  const indent = first ? indentOf(first) : '';
  if (indent === null) return;
  const lines = [`${indent}${section}:`, `${indent}  ${name}: ${source}`];
  yield below(text, text.length, lines);
  // The end of the file is not the end of the map (`...`).
  if (root) yield below(text, pairEnd(root.items.at(-1)!), lines);
}

/**
 * `edited` when every setting but `spec`'s, and `commands`, read as in `text`; otherwise an
 * `invalid_params` error: the value is shared with them (a YAML anchor and its alias), so that an
 * edit of one value would change them too.
 */
function othersKept(text: string, edited: string, spec: SettingSpec): string {
  const before = parseSettings(text);
  const after = parseSettings(edited);
  const changed = SETTINGS.filter((other) => other !== spec && !sameValue(other.get(before.values), other.get(after.values))).map((other) => other.key);
  if (JSON.stringify(before.commands) !== JSON.stringify(after.commands)) changed.push(COMMANDS_KEY);
  if (changed.length > 0) {
    throw new MindalError('invalid_params', `${SETTINGS_FILE}: ${spec.key} shares its value with ${changed.join(', ')} (a YAML anchor); edit the file by hand; ${SETTINGS_UNCHANGED}`);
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
  const read = spec.check(plainValue(doc, doc.getIn(spec.path, true)));
  return read !== undefined && sameValue(read, value);
}
