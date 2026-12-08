// App settings (`settings.yaml`): parsing, the default file, reading, creating and editing it, the
// window's view of them. Temp folders only.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Model } from '../../src/core/model';
import {
  DEFAULT_SETTINGS_TEXT,
  defaultSettings,
  ensureSettingsFile,
  linkTarget,
  parseSettings,
  readSettings,
  SETTINGS,
  setSettingInText,
  settingsPath,
} from '../../src/core/settings';
import { MindalError, type EventMessage } from '../../src/core/types';
import { settingsMessage, settingsProperties } from '../../src/renderer/app-settings';

const root = mkdtempSync(join(tmpdir(), 'mindal-settings-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let count = 0;
function dataDir(): string {
  const dir = join(root, `d${++count}`);
  mkdirSync(dir);
  return dir;
}

const DEFAULTS = { bar: { height: 28, 'font-size': 12, color: '#d4d4d4' } };

/** The error `setSettingInText` throws. */
function refusal(text: string, key: string, value: string): MindalError {
  try {
    setSettingInText(text, key, value);
  } catch (error) {
    if (error instanceof MindalError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('settings table and default file', () => {
  it('has the three bar settings with their defaults', () => {
    expect(SETTINGS.map((s) => [s.key, s.default])).toEqual([
      ['bar.height', 28],
      ['bar.font-size', 12],
      ['bar.color', '#d4d4d4'],
    ]);
    expect(defaultSettings()).toEqual(DEFAULTS);
  });

  it('writes the default file of the spec, which parses to the defaults', () => {
    expect(DEFAULT_SETTINGS_TEXT).toBe(
      [
        '# Mindal settings. Saved changes apply at once.',
        'bar:',
        '  height: 28      # session bar height, 20–48 px',
        '  font-size: 12   # session bar text, 9–20 px',
        '  color: "#d4d4d4"  # session bar text colour, #rgb or #rrggbb',
        '',
      ].join('\n'),
    );
    expect(parseSettings(DEFAULT_SETTINGS_TEXT)).toEqual({ values: DEFAULTS, errors: [] });
  });
});

describe('parseSettings', () => {
  it('gives the defaults for an empty file, a comment or an empty section', () => {
    for (const text of ['', '\n', '# nothing yet\n', 'bar:\n']) expect(parseSettings(text)).toEqual({ values: DEFAULTS, errors: [] });
  });

  it('reads the values, a hex colour lower-cased', () => {
    expect(parseSettings('bar:\n  height: 40\n  font-size: 16\n  color: "#FFF"\n')).toEqual({
      values: { bar: { height: 40, 'font-size': 16, color: '#fff' } },
      errors: [],
    });
    expect(parseSettings('bar: {height: 20}\n').values.bar.height).toBe(20);
  });

  it('gives a wrong value its default and says so', () => {
    const state = parseSettings('bar:\n  height: 100\n  font-size: 12.5\n  color: red\n');
    expect(state.values).toEqual(DEFAULTS);
    expect(state.errors).toEqual([
      'settings.yaml: bar.height must be a whole number from 20 to 48; 28 is used',
      'settings.yaml: bar.font-size must be a whole number from 9 to 20; 12 is used',
      'settings.yaml: bar.color must be a hex colour #rgb or #rrggbb (in quotes in the file: "#d4d4d4"); #d4d4d4 is used',
    ]);
    // Unquoted, `#fff` is a YAML comment: no value.
    expect(parseSettings('bar:\n  color: #fff\n').errors).toEqual([expect.stringMatching(/^settings\.yaml: bar\.color must be a hex colour/)]);
    // A quoted number is not a number.
    expect(parseSettings('bar:\n  height: "30"\n').errors).toHaveLength(1);
  });

  it('keeps the good values next to a wrong one', () => {
    const state = parseSettings('bar:\n  height: 19\n  font-size: 9\n');
    expect(state.values.bar).toEqual({ height: 28, 'font-size': 9, color: '#d4d4d4' });
    expect(state.errors).toHaveLength(1);
  });

  it('names unknown keys', () => {
    expect(parseSettings('bar:\n  width: 3\ntheme: dark\n')).toEqual({
      values: DEFAULTS,
      errors: ['settings.yaml: unknown setting bar.width', 'settings.yaml: unknown setting theme'],
    });
  });

  it('gives the defaults for broken YAML, naming the problem and its line', () => {
    const state = parseSettings('bar:\n  height: 30\n height: 3\n');
    expect(state.values).toEqual(DEFAULTS);
    expect(state.errors).toEqual(['settings.yaml: All mapping items must start at the same column at line 3, column 1; the defaults are used']);
    expect(parseSettings('bar:\n  height: 30\n  height: 31\n').errors).toEqual([expect.stringMatching(/^settings\.yaml: Map keys must be unique at line 3/)]);
  });

  it('refuses a root or section that is not a map', () => {
    expect(parseSettings('- bar\n')).toEqual({ values: DEFAULTS, errors: ['settings.yaml: the file must be a map of settings (like "bar:"); the defaults are used'] });
    expect(parseSettings('bar: 30\n')).toEqual({ values: DEFAULTS, errors: ['settings.yaml: bar must be a map of settings; its defaults are used'] });
  });
});

describe('the file in the data folder', () => {
  it('reads the defaults without a file and creates the default file once', () => {
    const dir = dataDir();
    expect(readSettings(dir)).toEqual({ values: DEFAULTS, errors: [] });
    expect(ensureSettingsFile(dir)).toBe(true);
    expect(readFileSync(settingsPath(dir), 'utf8')).toBe(DEFAULT_SETTINGS_TEXT);
    writeFileSync(settingsPath(dir), 'bar:\n  height: 33\n');
    expect(ensureSettingsFile(dir)).toBe(false);
    expect(readSettings(dir).values.bar.height).toBe(33);
  });

  it('creates a missing data folder', () => {
    const dir = join(root, 'new', 'data');
    ensureSettingsFile(dir);
    expect(statSync(settingsPath(dir)).isFile()).toBe(true);
  });

  it('gives the defaults with an error for a settings.yaml that is not a file', () => {
    const dir = dataDir();
    mkdirSync(settingsPath(dir));
    const state = readSettings(dir);
    expect(state.values).toEqual(DEFAULTS);
    expect(state.errors).toEqual([expect.stringMatching(/^settings\.yaml: .*; the defaults are used$/)]);
  });
});

describe('setSettingInText', () => {
  it('changes a value in place, keeping comments, layout and the comment column', () => {
    const text = setSettingInText(DEFAULT_SETTINGS_TEXT, 'bar.height', '40');
    expect(text).toBe(DEFAULT_SETTINGS_TEXT.replace('height: 28      #', 'height: 40      #'));
    const colour = setSettingInText(text, 'bar.color', '#FFF');
    expect(colour).toContain('  color: "#fff"     # session bar text colour');
    expect(setSettingInText(colour, 'bar.color', '#ffffff')).toContain('  color: "#ffffff"  # session bar text colour');
    expect(parseSettings(setSettingInText(DEFAULT_SETTINGS_TEXT, 'bar.font-size', '9')).values.bar['font-size']).toBe(9);
  });

  it('keeps unknown keys and other comments, and adds a missing key or section', () => {
    const text = '# mine\nbar:\n  height: 30 # tall\n  shadow: yes\ntheme: dark # later\n';
    const edited = setSettingInText(text, 'bar.font-size', '14');
    expect(edited).toContain('# mine');
    expect(edited).toContain('height: 30 # tall');
    expect(edited).toContain('shadow: yes');
    expect(edited).toContain('theme: dark # later');
    expect(parseSettings(edited).values.bar).toEqual({ height: 30, 'font-size': 14, color: '#d4d4d4' });
    expect(parseSettings(setSettingInText('theme: dark\n', 'bar.height', '22')).values.bar.height).toBe(22);
    expect(parseSettings(setSettingInText('', 'bar.color', '#123')).values.bar.color).toBe('#123');
    expect(parseSettings(setSettingInText('bar:\n', 'bar.height', '25')).values.bar.height).toBe(25);
    // A colour without quotes would be a comment: it is written quoted.
    expect(setSettingInText('', 'bar.color', '#123')).toContain('"#123"');
  });

  it('refuses an unknown key and a wrong value', () => {
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'bar.width', '3')).toMatchObject({
      code: 'invalid_params',
      message: 'Unknown setting: bar.width (the settings are bar.height, bar.font-size, bar.color)',
    });
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'bar.height', '100').message).toBe('bar.height must be a whole number from 20 to 48: 100');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'bar.height', '30.5').code).toBe('invalid_params');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'bar.font-size', 'big').code).toBe('invalid_params');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'bar.color', 'red').code).toBe('invalid_params');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'bar.color', '#zz').code).toBe('invalid_params');
  });

  it('refuses broken YAML and a root or bar that is not a map, naming the file and the problem', () => {
    expect(refusal('bar:\n  height: 30\n height: 3\n', 'bar.height', '30').message).toBe(
      'settings.yaml does not parse: All mapping items must start at the same column at line 3, column 1; settings.yaml was not changed',
    );
    expect(refusal('- one\n', 'bar.height', '30').message).toBe('settings.yaml: the file is not a map of settings; settings.yaml was not changed');
    expect(refusal('bar: 30\n', 'bar.height', '30').message).toBe('settings.yaml: bar is not a map of settings; settings.yaml was not changed');
    expect(refusal('bar: [1]\n', 'bar.height', '30').code).toBe('invalid_params');
  });

  it('refuses a value shared with another setting through a YAML anchor', () => {
    const text = 'bar:\n  height: &h 20\n  font-size: *h\n';
    expect(parseSettings(text).values.bar).toEqual({ height: 20, 'font-size': 20, color: '#d4d4d4' });
    expect(refusal(text, 'bar.height', '30')).toMatchObject({
      code: 'invalid_params',
      message: 'settings.yaml: bar.height shares its value with bar.font-size (a YAML anchor); edit the file by hand; settings.yaml was not changed',
    });
    // The alias's own setting can change: only it moves.
    expect(parseSettings(setSettingInText(text, 'bar.font-size', '14')).values.bar).toEqual({ height: 20, 'font-size': 14, color: '#d4d4d4' });
  });
});

describe('linkTarget', () => {
  it('gives the file a symbolic link points to, also a dangling one, and a plain path as it is', () => {
    const dir = realpathSync(dataDir());
    const file = join(dir, 'real.yaml');
    writeFileSync(file, 'bar:\n');
    const link = join(dir, 'link.yaml');
    symlinkSync('real.yaml', link);
    const chain = join(dir, 'chain.yaml');
    symlinkSync(link, chain);
    expect(linkTarget(link)).toBe(file);
    expect(linkTarget(chain)).toBe(file);
    expect(linkTarget(file)).toBe(file);
    expect(linkTarget(join(dir, 'missing.yaml'))).toBe(join(dir, 'missing.yaml'));
    const dangling = join(dir, 'dangling.yaml');
    symlinkSync(join(dir, 'later', '..', 'gone.yaml'), dangling);
    mkdirSync(join(dir, 'later'));
    expect(linkTarget(dangling)).toBe(join(dir, 'gone.yaml'));
  });

  it('lets ensureSettingsFile write the default file through a dangling link, which stays a link', () => {
    const dir = realpathSync(dataDir());
    const target = join(dir, 'dotfiles.yaml');
    symlinkSync(target, settingsPath(dir));
    expect(ensureSettingsFile(dir)).toBe(true);
    expect(lstatSync(settingsPath(dir)).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(DEFAULT_SETTINGS_TEXT);
  });
});

describe('the Model keeps the settings', () => {
  it('starts with the given settings (default: the defaults) and sends settings.changed on every read', () => {
    expect(new Model().getSettings()).toEqual({ values: DEFAULTS, errors: [] });
    const model = new Model({ settings: parseSettings('bar:\n  height: 40\n') });
    expect(model.getSettings().values.bar.height).toBe(40);
    const events: EventMessage[] = [];
    model.subscribe((m) => events.push(m));
    const state = parseSettings('bar:\n  height: 1\n');
    model.setSettings(state);
    model.setSettings(state);
    expect(events).toEqual([
      { event: 'settings.changed', data: state },
      { event: 'settings.changed', data: state },
    ]);
    expect(model.getSettings()).toEqual(state);
    // Not part of the saved state.
    expect(JSON.stringify(model.exportState())).not.toContain('height');
  });
});

describe('the skill', () => {
  it('lists every setting with its default in its Settings section', () => {
    const skill = readFileSync(join(import.meta.dirname, '../../src/cli/skill.md'), 'utf8');
    const start = skill.indexOf('## Settings');
    const section = skill.slice(start, skill.indexOf('\n## ', start + 1));
    expect(start).toBeGreaterThan(0);
    const keys = [...section.matchAll(/^\| `([a-z.-]+)` \| `?([^`|]+?)`? \|/gm)].map((m) => [m[1], m[2]]);
    expect(keys).toEqual(SETTINGS.map((spec) => [spec.key, String(spec.default)]));
  });
});

describe('the window applies the settings', () => {
  it('sets the bar variables and shows the problems', () => {
    expect(settingsProperties({ bar: { height: 40, 'font-size': 16, color: '#ffffff' } })).toEqual([
      ['--session-bar-height', '40px'],
      ['--session-bar-font-size', '16px'],
      ['--session-bar-color', '#ffffff'],
    ]);
    expect(settingsMessage({ values: DEFAULTS, errors: [] })).toBeNull();
    expect(settingsMessage({ values: DEFAULTS, errors: ['a', 'b'] })).toBe('a\nb');
  });
});
