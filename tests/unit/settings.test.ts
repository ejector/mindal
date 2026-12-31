// App settings (`settings.yaml`): parsing, the default file, reading, creating and editing it, the
// window's view of them. Temp folders only.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Model } from '../../src/core/model';
import {
  DEFAULT_SETTINGS_TEXT,
  defaultSettings,
  defaultSettingsText,
  ensureSettingsFile,
  linkTarget,
  parseSettings,
  readSettingsChoice,
  restoreTurnedOff,
  SETTINGS,
  setSettingInText,
  settingsPath,
  settingsProblems,
  themeFileName,
  themeNames,
  writeSetting,
} from '../../src/core/settings';
import { DEFAULT_TERMINAL_FONT_FAMILY, sameValue, showValue } from '../../src/core/settings-table';
import { DARK_THEME, LIGHT_THEME } from '../../src/core/terminal-theme';
import { MindalError, type AppSettings, type EventMessage } from '../../src/core/types';
import { MAX_TERMINAL_FONT_SIZE, MIN_TERMINAL_FONT_SIZE, settingsMessage, settingsProperties, TerminalZoom } from '../../src/renderer/app-settings';

const root = mkdtempSync(join(tmpdir(), 'mindal-settings-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let count = 0;
function dataDir(): string {
  const dir = join(root, `d${++count}`);
  mkdirSync(dir);
  return dir;
}

const DEFAULTS: AppSettings = {
  bar: { height: 28, 'font-size': 12, color: '#d4d4d4' },
  restore: { enabled: false, commands: ['claude'] },
  notifications: { statuses: [], sound: false },
  terminal: { 'font-family': DEFAULT_TERMINAL_FONT_FAMILY, 'font-size': 13, theme: 'dark', shell: 'default' },
};

/** The defaults with some sections changed. */
function withValues(changes: { [S in keyof AppSettings]?: Partial<AppSettings[S]> }): AppSettings {
  const values = structuredClone(DEFAULTS);
  for (const [section, fields] of Object.entries(changes)) Object.assign(values[section as keyof AppSettings], fields);
  return values;
}

/** A settings.yaml of Mindal 0.1.1: the bar settings only. */
const TEXT_0_1_1 = [
  '# Mindal settings. Saved changes apply at once.',
  'bar:',
  '  height: 30      # session bar height, 20–48 px',
  '  font-size: 12   # session bar text, 9–20 px',
  '  color: "#d4d4d4"  # session bar text colour, #rgb or #rrggbb',
  '',
].join('\n');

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
  it('has the bar, restore, notification and terminal settings with their defaults', () => {
    expect(SETTINGS.map((s) => [s.key, s.default])).toEqual([
      ['bar.height', 28],
      ['bar.font-size', 12],
      ['bar.color', '#d4d4d4'],
      ['restore.enabled', false],
      ['restore.commands', ['claude']],
      ['notifications.statuses', []],
      ['notifications.sound', false],
      ['terminal.font-family', DEFAULT_TERMINAL_FONT_FAMILY],
      ['terminal.font-size', 13],
      ['terminal.theme', 'dark'],
      ['terminal.shell', 'default'],
    ]);
    expect(defaultSettings()).toEqual(DEFAULTS);
  });

  it('gives fresh defaults each time: a list is never shared', () => {
    const first = defaultSettings();
    first.restore.commands.push('aider');
    expect(defaultSettings().restore.commands).toEqual(['claude']);
    expect(SETTINGS.find((s) => s.key === 'restore.commands')!.default).toEqual(['claude']);
  });

  it('shows and compares values, a list by its items', () => {
    expect(showValue(['blocked', 'done'])).toBe('[blocked, done]');
    expect(showValue([])).toBe('[]');
    expect(showValue(false)).toBe('false');
    expect(showValue(13)).toBe('13');
    expect(sameValue(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameValue(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameValue([], [])).toBe(true);
    expect(sameValue([], '')).toBe(false);
    expect(sameValue(true, true)).toBe(true);
    expect(sameValue(1, '1')).toBe(false);
  });

  it('writes the default file of the spec, which parses to the defaults', () => {
    expect(DEFAULT_SETTINGS_TEXT).toBe(defaultSettingsText(process.platform));
    expect(defaultSettingsText('linux')).toBe(defaultSettingsText('darwin').replace('Cmd+G', 'Ctrl+Shift+G'));
    expect(defaultSettingsText('darwin')).toBe(
      [
        '# Mindal settings. Saved changes apply at once.',
        'bar:',
        '  height: 28      # session bar height, 20–48 px',
        '  font-size: 12   # session bar text, 9–20 px',
        '  color: "#d4d4d4"  # session bar text colour, #rgb or #rrggbb',
        'restore:',
        '  enabled: false  # retype the saved commands of stopped sessions, true or false',
        '  commands: [claude]  # the programs restore.enabled retypes',
        'notifications:',
        '  statuses: []    # notify when a session becomes blocked or done: [blocked, done]',
        '  sound: false    # notifications play a sound, true or false',
        'terminal:',
        `  font-family: '${DEFAULT_TERMINAL_FONT_FAMILY}'  # terminal font list (CSS font-family)`,
        '  font-size: 13   # terminal text, 6–48 px',
        '  theme: "dark"   # dark, light or <name> of themes/<name>.json',
        '  shell: "default"  # shell of new sessions: default, pwsh, powershell, cmd, git-bash, wsl, or a shell\'s path or command line',
        '# Your own commands: programs that open over the selected session, by a key or in the Commands menu.',
        '# commands:',
        '#   - name: Lazygit',
        '#     key: Cmd+G',
        '#     run: lazygit',
        '#   - name: Tests',
        '#     run: npm test',
        '#     wait: true  # keep the output until a key is pressed',
        '',
      ].join('\n'),
    );
    expect(parseSettings(DEFAULT_SETTINGS_TEXT)).toEqual({ values: DEFAULTS, errors: [], commands: [], terminalTheme: DARK_THEME });
  });

  it('reads a 0.1.1 file without the new settings: they are their defaults, without problems', () => {
    expect(parseSettings(TEXT_0_1_1)).toEqual({ values: withValues({ bar: { height: 30 } }), errors: [], commands: [], terminalTheme: DARK_THEME });
  });
});

describe('numeric limits', () => {
  it('gives the whole-number settings their range, and the others none', () => {
    const limits = Object.fromEntries(SETTINGS.filter((s) => s.min !== undefined || s.max !== undefined).map((s) => [s.key, [s.min, s.max]]));
    expect(limits).toEqual({ 'bar.height': [20, 48], 'bar.font-size': [9, 20], 'terminal.font-size': [6, 48] });
    for (const spec of SETTINGS.filter((s) => s.min !== undefined)) {
      expect(spec.fromText(String(spec.min))).toBe(spec.min);
      expect(spec.fromText(String(spec.max))).toBe(spec.max);
      expect(spec.fromText(String(spec.min! - 1))).toBeUndefined();
      expect(spec.fromText(String(spec.max! + 1))).toBeUndefined();
    }
  });
});

describe('parseSettings', () => {
  it('gives the defaults for an empty file, a comment or an empty section', () => {
    for (const text of ['', '\n', '# nothing yet\n', 'bar:\n']) expect(parseSettings(text)).toEqual({ values: DEFAULTS, errors: [], commands: [], terminalTheme: DARK_THEME });
  });

  it('reads the values, a hex colour lower-cased', () => {
    expect(parseSettings('bar:\n  height: 40\n  font-size: 16\n  color: "#FFF"\n')).toEqual({
      values: withValues({ bar: { height: 40, 'font-size': 16, color: '#fff' } }),
      errors: [],
      commands: [],
      terminalTheme: DARK_THEME,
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

  it('reads booleans, strings and lists, flow or block, aliases resolved and duplicates dropped', () => {
    const text = [
      'restore:',
      '  enabled: true',
      '  commands:',
      '    - claude',
      '    - &tool aider',
      '    - claude',
      'notifications:',
      '  statuses: [done, blocked]',
      '  sound: true',
      'terminal:',
      '  font-family: "  JetBrains Mono, monospace "',
      '  font-size: 16',
      '  theme: solarized_dark-2',
      'extra:',
      '  list: [*tool]',
      '',
    ].join('\n');
    const state = parseSettings(text);
    expect(state.values).toEqual(
      withValues({
        restore: { enabled: true, commands: ['claude', 'aider'] },
        notifications: { statuses: ['done', 'blocked'], sound: true },
        terminal: { 'font-family': 'JetBrains Mono, monospace', 'font-size': 16, theme: 'solarized_dark-2' },
      }),
    );
    expect(state.errors).toEqual(['settings.yaml: unknown setting extra']);
    expect(parseSettings('restore:\n  commands: []\nnotifications:\n  statuses: []\n').values.restore.commands).toEqual([]);
  });

  it('gives a wrong boolean, string or list its default and says so', () => {
    const state = parseSettings(
      [
        'restore:',
        '  enabled: yes',
        '  commands: claude',
        'notifications:',
        '  statuses: [blocked, working]',
        '  sound: 1',
        'terminal:',
        '  font-family: ""',
        '  font-size: 5',
        '  theme: ../dark',
        '',
      ].join('\n'),
    );
    expect(state.values).toEqual(DEFAULTS);
    expect(state.errors).toEqual([
      'settings.yaml: restore.enabled must be true or false; false is used',
      'settings.yaml: restore.commands must be a list of program names (like [claude] or []); [claude] is used',
      'settings.yaml: notifications.statuses must be a list of blocked, done (like [blocked, done] or []); [] is used',
      'settings.yaml: notifications.sound must be true or false; false is used',
      `settings.yaml: terminal.font-family must be a font list (CSS font-family); ${DEFAULT_TERMINAL_FONT_FAMILY} is used`,
      'settings.yaml: terminal.font-size must be a whole number from 6 to 48; 13 is used',
      'settings.yaml: terminal.theme must be dark, light or the name of a theme file in themes/ (letters, digits, _ and -); dark is used',
    ]);
    // Items that are not words: a number, a nested list, a map, a word with a space.
    for (const list of ['[1]', '[[claude]]', '[{a: b}]', '["two words"]', '[null]', '["[claude]"]', '["#x"]', '["-c"]']) {
      expect(parseSettings(`restore:\n  commands: ${list}\n`).errors).toHaveLength(1);
    }
  });

  it('names unknown keys', () => {
    expect(parseSettings('bar:\n  width: 3\ntheme: dark\n')).toEqual({
      values: DEFAULTS,
      errors: ['settings.yaml: unknown setting bar.width', 'settings.yaml: unknown setting theme'],
      commands: [],
      terminalTheme: DARK_THEME,
    });
  });

  it('gives the defaults for broken YAML, naming the problem and its line', () => {
    const state = parseSettings('bar:\n  height: 30\n height: 3\n');
    expect(state.values).toEqual(DEFAULTS);
    expect(state.errors).toEqual(['settings.yaml: All mapping items must start at the same column at line 3, column 1; the defaults are used']);
    expect(parseSettings('bar:\n  height: 30\n  height: 31\n').errors).toEqual([expect.stringMatching(/^settings\.yaml: Map keys must be unique at line 3/)]);
  });

  it('refuses a root or section that is not a map', () => {
    expect(parseSettings('- bar\n')).toEqual({ values: DEFAULTS, errors: ['settings.yaml: the file must be a map of settings (like "bar:"); the defaults are used'], commands: [], terminalTheme: DARK_THEME });
    expect(parseSettings('bar: 30\n')).toEqual({ values: DEFAULTS, errors: ['settings.yaml: bar must be a map of settings; its defaults are used'], commands: [], terminalTheme: DARK_THEME });
  });
});

describe('the terminal theme', () => {
  it('is the built-in theme terminal.theme names, dark for a file name until the file is read', () => {
    expect(parseSettings('terminal:\n  theme: light\n').terminalTheme).toEqual(LIGHT_THEME);
    expect(parseSettings('terminal:\n  theme: dark\n').terminalTheme).toEqual(DARK_THEME);
    expect(parseSettings('terminal:\n  theme: solarized\n').terminalTheme).toEqual(DARK_THEME);
    expect(themeFileName(parseSettings('terminal:\n  theme: solarized\n').values)).toBe('solarized.json');
    expect(themeFileName(parseSettings('terminal:\n  theme: light\n').values)).toBeNull();
  });

  it('reads the theme file in themes/, or uses dark and says why', () => {
    const dir = dataDir();
    writeFileSync(settingsPath(dir), 'terminal:\n  theme: paper\n');
    expect(readSettingsChoice(dir).state).toMatchObject({
      commands: [],
      terminalTheme: DARK_THEME,
      errors: ['themes/paper.json: not found (terminal.theme is paper); the dark theme is used'],
    });
    mkdirSync(join(dir, 'themes'));
    writeFileSync(join(dir, 'themes', 'paper.json'), '{"background": "#FFF", "foreground": "#000000", "red": "#a00"}');
    expect(readSettingsChoice(dir).state).toEqual({
      values: withValues({ terminal: { theme: 'paper' } }),
      errors: [],
      commands: [],
      terminalTheme: { ...LIGHT_THEME, background: '#ffffff', foreground: '#000000', cursor: '#000000', red: '#aa0000' },
    });
    writeFileSync(join(dir, 'themes', 'paper.json'), '{"background": "#fff",');
    const broken = readSettingsChoice(dir).state;
    expect(broken.terminalTheme).toEqual(DARK_THEME);
    expect(broken.errors).toEqual([expect.stringMatching(/^themes\/paper\.json: not valid JSON \(.+\); the dark theme is used$/)]);
    writeFileSync(join(dir, 'themes', 'paper.json'), '{"background": "#fff", "glow": "#000", "blue": "blue"}');
    expect(readSettingsChoice(dir).state).toMatchObject({
      terminalTheme: { background: '#ffffff' },
      errors: ['themes/paper.json: unknown key glow', 'themes/paper.json: blue must be a hex colour "#rgb" or "#rrggbb"; the light theme\'s is used'],
    });
    // Problems of settings.yaml come first.
    writeFileSync(settingsPath(dir), 'terminal:\n  theme: paper\n  font-size: 99\n');
    expect(readSettingsChoice(dir).state.errors[0]).toMatch(/^settings\.yaml: terminal\.font-size/);
  });
});

describe('the file in the data folder', () => {
  it('reads the defaults without a file and creates the default file once', () => {
    const dir = dataDir();
    expect(readSettingsChoice(dir).state).toEqual({ values: DEFAULTS, errors: [], commands: [], terminalTheme: DARK_THEME });
    expect(ensureSettingsFile(dir)).toBe(true);
    expect(readFileSync(settingsPath(dir), 'utf8')).toBe(DEFAULT_SETTINGS_TEXT);
    writeFileSync(settingsPath(dir), 'bar:\n  height: 33\n');
    expect(ensureSettingsFile(dir)).toBe(false);
    expect(readSettingsChoice(dir).state.values.bar.height).toBe(33);
  });

  it('creates a missing data folder', () => {
    const dir = join(root, 'new', 'data');
    ensureSettingsFile(dir);
    expect(statSync(settingsPath(dir)).isFile()).toBe(true);
  });

  it('gives the defaults with an error for a settings.yaml that is not a file', () => {
    const dir = dataDir();
    mkdirSync(settingsPath(dir));
    const state = readSettingsChoice(dir).state;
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

  it('sets booleans, strings and lists, a list as a flow sequence, and reads each back', () => {
    const cases: [string, string, unknown][] = [
      ['restore.enabled', 'true', true],
      ['restore.enabled', ' false ', false],
      ['restore.commands', 'claude, aider,codex', ['claude', 'aider', 'codex']],
      ['restore.commands', '', []],
      ['restore.commands', 'claude,claude', ['claude']],
      ['notifications.statuses', 'blocked,done', ['blocked', 'done']],
      ['notifications.statuses', 'done', ['done']],
      ['notifications.statuses', '', []],
      ['notifications.statuses', '[blocked, done]', ['blocked', 'done']],
      ['notifications.statuses', ' [] ', []],
      ['restore.commands', '[claude]', ['claude']],
      ['restore.commands', '[claude,codex]', ['claude', 'codex']],
      ['notifications.sound', 'true', true],
      ['terminal.font-family', 'JetBrains Mono, "Fira Code", monospace', 'JetBrains Mono, "Fira Code", monospace'],
      ['terminal.font-family', "Bob's Mono", "Bob's Mono"],
      ['terminal.font-size', '16', 16],
      ['terminal.theme', 'light', 'light'],
      ['terminal.theme', 'my-theme_2', 'my-theme_2'],
      ['terminal.shell', '/bin/sh', '/bin/sh'],
      ['terminal.shell', ' git-bash ', 'git-bash'],
      ['terminal.shell', '/bin/bash --noprofile --norc', '/bin/bash --noprofile --norc'],
      ['terminal.shell', '"/Applications/My Shell/bin/fish" -l', '"/Applications/My Shell/bin/fish" -l'],
      ['terminal.shell', 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe'],
      // Any value is taken: whether the shell exists is known when a session starts.
      ['terminal.shell', '/missing/shell', '/missing/shell'],
    ];
    for (const [key, value, expected] of cases) {
      for (const text of [DEFAULT_SETTINGS_TEXT, TEXT_0_1_1, '']) {
        const edited = setSettingInText(text, key, value);
        const spec = SETTINGS.find((s) => s.key === key)!;
        expect(parseSettings(edited).errors).toEqual([]);
        expect(spec.get(parseSettings(edited).values)).toEqual(expected);
      }
    }
    expect(setSettingInText(DEFAULT_SETTINGS_TEXT, 'notifications.statuses', 'blocked,done')).toContain(
      '  statuses: [blocked, done] # notify when a session becomes blocked or done',
    );
    expect(setSettingInText(DEFAULT_SETTINGS_TEXT, 'restore.commands', '')).toContain('  commands: []        # the programs restore.enabled retypes');
    expect(setSettingInText(DEFAULT_SETTINGS_TEXT, 'restore.enabled', 'true')).toContain('  enabled: true   # retype the saved commands');
    // A key missing from a 0.1.1 file is added under its section; the user's comments stay.
    const added = setSettingInText(TEXT_0_1_1, 'notifications.statuses', 'blocked');
    expect(added).toContain('# session bar height, 20–48 px');
    expect(added).toContain('notifications:\n  statuses: [blocked]');
    // Items that would read back as another type are quoted.
    const odd = setSettingInText('', 'restore.commands', 'true,1,null,c#,!foo');
    expect(parseSettings(odd).values.restore.commands).toEqual(['true', '1', 'null', 'c#', '!foo']);
    // A block sequence is replaced by a flow one.
    const block = setSettingInText('restore:\n  commands:\n    - claude\n    - aider\nbar:\n  height: 30 # mine\n', 'restore.commands', 'codex');
    expect(parseSettings(block).values).toEqual(withValues({ bar: { height: 30 }, restore: { commands: ['codex'] } }));
    expect(block).toContain('height: 30 # mine');
  });

  it('refuses a wrong boolean, string or list', () => {
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'restore.enabled', 'yes').message).toBe('restore.enabled must be true or false: yes');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'notifications.sound', 'True').code).toBe('invalid_params');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'notifications.statuses', 'blocked,working').message).toBe(
      "notifications.statuses must be a list of blocked, done separated by commas (like blocked,done or ''): blocked,working",
    );
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'restore.commands', 'my tool').code).toBe('invalid_params');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'restore.commands', 'x y').message).toBe(
      "restore.commands must be a list of program names separated by commas (like claude or ''): x y",
    );
    // Not program names: brackets left inside an item, a leading # or -.
    for (const bad of ['[claude', 'claude]', '[[claude]]', '#x', 'claude, -c']) {
      expect(refusal(DEFAULT_SETTINGS_TEXT, 'restore.commands', bad).code).toBe('invalid_params');
    }
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'terminal.font-family', '  ').code).toBe('invalid_params');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'terminal.theme', '../x').code).toBe('invalid_params');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'terminal.font-size', '49').code).toBe('invalid_params');
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'terminal.shell', '  ').message).toBe(
      "terminal.shell must be default, pwsh, powershell, cmd, git-bash, wsl, or a shell's path or command line:   ",
    );
  });

  it('reads a list through one alias level and never expands nested ones', () => {
    // An alias to a list, and items that are aliases to scalars, read as their values.
    expect(parseSettings('x: &c [claude]\nrestore:\n  commands: *c\n').values.restore.commands).toEqual(['claude']);
    expect(parseSettings('x: &c claude\nrestore:\n  commands: [*c, codex]\n').values.restore.commands).toEqual(['claude', 'codex']);
    // A list that holds an alias to itself is a wrong value, not a stack overflow.
    const cycle = parseSettings('restore:\n  commands: &a [*a]\n');
    expect(cycle.values).toEqual(DEFAULTS);
    expect(cycle.errors).toEqual(['settings.yaml: restore.commands must be a list of program names (like [claude] or []); [claude] is used']);
    expect(parseSettings(setSettingInText('restore:\n  commands: &a [*a]\nbar:\n  height: 30\n', 'bar.height', '31')).values.bar.height).toBe(31);
    expect(parseSettings(setSettingInText('restore:\n  commands: &a [*a]\n', 'restore.commands', 'claude')).values.restore.commands).toEqual(['claude']);
    // Nested anchors (a "billion laughs" file) are read at once.
    const lines = [`l0: &l0 [${Array(10).fill('a').join(', ')}]`];
    for (let i = 1; i <= 8; i++) lines.push(`l${i}: &l${i} [${Array(10).fill(`*l${i - 1}`).join(', ')}]`);
    const laughs = `${lines.join('\n')}\nrestore:\n  commands: *l8\n`;
    const started = Date.now();
    const state = parseSettings(laughs);
    expect(state.values.restore.commands).toEqual(['claude']);
    expect(state.errors).toContain('settings.yaml: restore.commands must be a list of program names (like [claude] or []); [claude] is used');
    expect(parseSettings(setSettingInText(laughs, 'bar.height', '30')).values.bar.height).toBe(30);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('refuses a list shared with another setting through a YAML anchor', () => {
    const text = 'restore:\n  commands: &l [claude]\nnotifications:\n  statuses: *l\n';
    // The alias is wrong for notifications.statuses anyway: its default is used.
    expect(parseSettings(text).values.notifications.statuses).toEqual([]);
    const shared = 'restore:\n  commands: &l [blocked]\nnotifications:\n  statuses: *l\n';
    expect(parseSettings(shared).values.notifications.statuses).toEqual(['blocked']);
    expect(refusal(shared, 'restore.commands', 'claude').message).toBe(
      'settings.yaml: restore.commands shares its value with notifications.statuses (a YAML anchor); edit the file by hand; settings.yaml was not changed',
    );
  });

  it('refuses an unknown key and a wrong value', () => {
    expect(refusal(DEFAULT_SETTINGS_TEXT, 'bar.width', '3')).toMatchObject({
      code: 'invalid_params',
      message: `Unknown setting: bar.width (the settings are ${SETTINGS.map((s) => s.key).join(', ')})`,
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

describe('writeSetting', () => {
  /** The error `writeSetting` throws. */
  function writeRefusal(dir: string, key: string, value: string): MindalError {
    try {
      writeSetting(dir, key, value);
    } catch (error) {
      if (error instanceof MindalError) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  }

  it('changes the value in the file, keeping its comments and unknown keys, and gives the new state', () => {
    const dir = dataDir();
    const text = '# mine\nbar:\n  height: 30   # tall\n  width: 3\nextra: yes\n';
    writeFileSync(settingsPath(dir), text);
    const state = writeSetting(dir, 'bar.height', '40');
    expect(readFileSync(settingsPath(dir), 'utf8')).toBe('# mine\nbar:\n  height: 40   # tall\n  width: 3\nextra: yes\n');
    expect(state.values.bar.height).toBe(40);
    expect(state.errors).toEqual(['settings.yaml: unknown setting bar.width', 'settings.yaml: unknown setting extra']);
  });

  it('writes the default file with the value when there is none, creating the data folder', () => {
    const dir = join(root, 'write-new', 'data');
    const state = writeSetting(dir, 'terminal.theme', 'light');
    const written = readFileSync(settingsPath(dir), 'utf8');
    expect(written).toBe(setSettingInText(DEFAULT_SETTINGS_TEXT, 'terminal.theme', 'light'));
    expect(written).toMatch(/^ {2}theme: "light" +# dark, light or <name> of themes\/<name>\.json$/m);
    expect(written.split('\n').length).toBe(DEFAULT_SETTINGS_TEXT.split('\n').length);
    expect(state.values).toEqual(withValues({ terminal: { theme: 'light' } }));
    expect(state.terminalTheme).toEqual(LIGHT_THEME);
    if (process.platform !== 'win32') {
      expect(statSync(settingsPath(dir)).mode & 0o777).toBe(0o644);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it('reads the theme file the new value names', () => {
    const dir = dataDir();
    mkdirSync(join(dir, 'themes'));
    writeFileSync(join(dir, 'themes', 'paper.json'), '{"background": "#ffffff"}');
    expect(writeSetting(dir, 'terminal.theme', 'paper').terminalTheme.background).toBe('#ffffff');
    expect(writeSetting(dir, 'terminal.theme', 'gone').errors).toEqual(['themes/gone.json: not found (terminal.theme is gone); the dark theme is used']);
  });

  it('writes through a symbolic link, which stays a link, and keeps the file mode', () => {
    const dir = realpathSync(dataDir());
    const target = join(dir, 'dotfiles.yaml');
    writeFileSync(target, 'bar:\n  height: 30\n');
    chmodSync(target, 0o600);
    symlinkSync(target, settingsPath(dir));
    writeSetting(dir, 'bar.height', '31');
    expect(lstatSync(settingsPath(dir)).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('bar:\n  height: 31\n');
    if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it('leaves the file as it is for an unknown key, a wrong value or a file that does not parse', () => {
    const dir = dataDir();
    writeFileSync(settingsPath(dir), 'bar:\n  height: 30\n');
    expect(writeRefusal(dir, 'bar.width', '3').code).toBe('invalid_params');
    expect(writeRefusal(dir, 'bar.height', '99')).toMatchObject({ code: 'invalid_params', message: 'bar.height must be a whole number from 20 to 48: 99' });
    expect(readFileSync(settingsPath(dir), 'utf8')).toBe('bar:\n  height: 30\n');
    const broken = 'bar:\n  height: 30\n height: 3\n';
    writeFileSync(settingsPath(dir), broken);
    expect(writeRefusal(dir, 'bar.height', '31').message).toMatch(/^settings\.yaml does not parse: .*; settings\.yaml was not changed$/);
    expect(readFileSync(settingsPath(dir), 'utf8')).toBe(broken);
  });

  it('names the file when it cannot be read', () => {
    const dir = dataDir();
    mkdirSync(settingsPath(dir));
    let message = '';
    try {
      writeSetting(dir, 'bar.height', '30');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message.startsWith(`${settingsPath(dir)}: `)).toBe(true);
  });
});

describe('settingsProblems', () => {
  it('gives a wrong value its key, a theme file problem terminal.theme and the rest no key', () => {
    const dir = dataDir();
    writeFileSync(
      settingsPath(dir),
      ['bar:', '  height: 99', '  color: red', '  width: 3', 'restore: on', 'notifications:', '  statuses: [late]', 'terminal:', '  theme: paper', 'extra: 1', ''].join('\n'),
    );
    mkdirSync(join(dir, 'themes'));
    writeFileSync(join(dir, 'themes', 'paper.json'), '{"glow": "#000"}');
    const problems = settingsProblems(readSettingsChoice(dir).state);
    expect(problems.map((p) => p.key)).toEqual(['bar.height', 'bar.color', null, null, 'notifications.statuses', null, 'terminal.theme']);
    expect(problems[0]).toEqual({ key: 'bar.height', text: 'settings.yaml: bar.height must be a whole number from 20 to 48; 28 is used' });
    expect(problems[6]).toEqual({ key: 'terminal.theme', text: 'themes/paper.json: unknown key glow' });
    // A missing or broken theme file.
    writeFileSync(settingsPath(dir), 'terminal:\n  theme: gone\n');
    expect(settingsProblems(readSettingsChoice(dir).state)).toEqual([{ key: 'terminal.theme', text: 'themes/gone.json: not found (terminal.theme is gone); the dark theme is used' }]);
  });

  it('gives every setting its own wrong values, not a setting whose key starts the same', () => {
    for (const spec of SETTINGS) {
      const section = spec.path[0];
      const state = parseSettings(`${section}:\n  ${spec.path[1]}: {}\n`);
      expect(settingsProblems(state)).toEqual([{ key: spec.key, text: state.errors[0] }]);
    }
  });

  it('gives broken YAML, a root or section that is not a map and an unreadable file no key', () => {
    expect(settingsProblems(parseSettings('bar:\n  height: 30\n height: 3\n')).map((p) => p.key)).toEqual([null]);
    expect(settingsProblems(parseSettings('- bar\n')).map((p) => p.key)).toEqual([null]);
    expect(settingsProblems(parseSettings('bar: 30\n')).map((p) => p.key)).toEqual([null]);
    const dir = dataDir();
    mkdirSync(settingsPath(dir));
    expect(settingsProblems(readSettingsChoice(dir).state).map((p) => p.key)).toEqual([null]);
    expect(settingsProblems(parseSettings(''))).toEqual([]);
  });
});

describe('themeNames', () => {
  it('lists the theme files terminal.theme can name, sorted regardless of case; none without the folder', () => {
    const dir = dataDir();
    expect(themeNames(dir)).toEqual([]);
    const themes = join(dir, 'themes');
    mkdirSync(themes);
    expect(themeNames(dir)).toEqual([]);
    for (const name of ['paper.json', 'Zen.json', 'my_theme-2.json', 'bad name.json', 'dot.ted.json', 'notes.txt', 'light.json', 'dark.json', '.json']) {
      writeFileSync(join(themes, name), '{}');
    }
    mkdirSync(join(themes, 'folder.json'));
    expect(themeNames(dir)).toEqual(['my_theme-2', 'paper', 'Zen']);
  });

  it('lists a symbolic link to a theme file and leaves a dangling one out', () => {
    const dir = dataDir();
    const themes = join(dir, 'themes');
    mkdirSync(themes);
    writeFileSync(join(dir, 'kept.json'), '{}');
    symlinkSync(join(dir, 'kept.json'), join(themes, 'linked.json'));
    symlinkSync(join(dir, 'gone.json'), join(themes, 'dangling.json'));
    expect(themeNames(dir)).toEqual(['linked']);
  });
});

describe('restoreTurnedOff', () => {
  it('is true only when the file sets restore.enabled to false', () => {
    expect(restoreTurnedOff('restore:\n  enabled: false\n')).toBe(true);
    expect(restoreTurnedOff(DEFAULT_SETTINGS_TEXT)).toBe(true);
    expect(restoreTurnedOff('restore: {enabled: false}\n')).toBe(true);
    // Another key's problem does not hide the choice.
    expect(restoreTurnedOff('restore:\n  enabled: false\nbar:\n  height: x\nnope: 1\n')).toBe(true);
    expect(restoreTurnedOff('restore:\n  enabled: true\n')).toBe(false);
  });

  it('is false when restore.enabled is false only as a default', () => {
    // No file, an empty one, no restore section or key, a misspelt key, a wrong value, broken YAML.
    expect(restoreTurnedOff(null)).toBe(false);
    for (const text of [
      '',
      'bar:\n  height: 1\n',
      'restore:\n  commands: [claude]\n',
      'restore:\n',
      'restore:\n  enable: true\n',
      'restore:\n  Enabled: true\n',
      'restore:\n  enabeld: false\n',
      'restore:\n  enabled: yes\n',
      'restore:\n  enabled: "false"\n',
      'restore: [\n',
      'restore: on\n',
      'restore:\n  enabled: false\n  enabled: false\n',
      '- a\n',
    ]) {
      expect(restoreTurnedOff(text), text).toBe(false);
    }
  });

  it('keeps the lines when a working enabled: true becomes enable: true', () => {
    const dir = dataDir();
    writeFileSync(settingsPath(dir), 'restore:\n  enabled: true\n');
    expect(readSettingsChoice(dir)).toMatchObject({ state: { values: { restore: { enabled: true } } }, restoreOff: false });
    writeFileSync(settingsPath(dir), 'restore:\n  enable: true\n');
    const read = readSettingsChoice(dir);
    expect(read.state.values.restore.enabled).toBe(false);
    expect(read.state.errors).toEqual(['settings.yaml: unknown setting restore.enable']);
    expect(read.restoreOff).toBe(false);
    writeFileSync(settingsPath(dir), 'restore:\n  enabled: false\n');
    expect(readSettingsChoice(dir).restoreOff).toBe(true);
  });
});

describe('the Model keeps the settings', () => {
  it('starts with the defaults and sends settings.changed on every read', () => {
    const model = new Model();
    expect(model.getSettings()).toEqual({ values: DEFAULTS, errors: [], commands: [], terminalTheme: DARK_THEME });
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
    expect(keys).toEqual(SETTINGS.map((spec) => [spec.key, showValue(spec.default)]));
  });
});

describe('the window applies the settings', () => {
  it('sets the bar and terminal variables and shows the problems', () => {
    const state = { values: withValues({ bar: { height: 40, 'font-size': 16, color: '#ffffff' }, terminal: { 'font-family': 'Fira Code' } }), errors: [], commands: [], terminalTheme: LIGHT_THEME };
    expect(settingsProperties(state)).toEqual([
      ['--session-bar-height', '40px'],
      ['--session-bar-font-size', '16px'],
      ['--session-bar-color', '#ffffff'],
      ['--terminal-font', 'Fira Code'],
      ['--terminal-bg', '#ffffff'],
    ]);
    expect(settingsMessage({ values: DEFAULTS, errors: [], commands: [], terminalTheme: DARK_THEME })).toBeNull();
    expect(settingsMessage({ values: DEFAULTS, errors: ['a', 'b'], commands: [], terminalTheme: DARK_THEME })).toBe('a\nb');
  });

  it('zooms the terminal text within 6–48 px; a new terminal.font-size ends the zoom', () => {
    const zoom = new TerminalZoom(13);
    expect(zoom.size).toBe(13);
    expect(zoom.step(1)).toBe(true);
    expect(zoom.step(1)).toBe(true);
    expect(zoom.size).toBe(15);
    expect(zoom.step(-1)).toBe(true);
    expect(zoom.size).toBe(14);
    expect(zoom.reset()).toBe(true);
    expect(zoom.size).toBe(13);
    expect(zoom.reset()).toBe(false);
    // The limits.
    for (let i = 0; i < 50; i++) zoom.step(1);
    expect(zoom.size).toBe(MAX_TERMINAL_FONT_SIZE);
    expect(zoom.step(1)).toBe(false);
    for (let i = 0; i < 50; i++) zoom.step(-1);
    expect(zoom.size).toBe(MIN_TERMINAL_FONT_SIZE);
    expect(zoom.step(-1)).toBe(false);
    // The same setting read again keeps the zoom; a new one ends it.
    expect(zoom.setBase(13)).toBe(false);
    expect(zoom.size).toBe(6);
    expect(zoom.setBase(16)).toBe(true);
    expect(zoom.size).toBe(16);
    zoom.step(1);
    expect(zoom.setBase(17)).toBe(false); // 16 + 1 = 17: the same size, the zoom ended
    expect(zoom.size).toBe(17);
    expect(zoom.reset()).toBe(false);
    // At the top, zooming out goes below the setting.
    const big = new TerminalZoom(48);
    expect(big.step(1)).toBe(false);
    expect(big.step(-1)).toBe(true);
    expect(big.size).toBe(47);
  });
});
