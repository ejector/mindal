// The user's own commands (`commands` in settings.yaml): reading and checking the list per platform,
// the problems it gives, and edits of other settings, which leave the list as it is.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS_TEXT, defaultSettingsText, parseSettings, setSettingInText, settingsProblems } from '../../src/core/settings';
import { MindalError, type UserCommand } from '../../src/core/types';
import { exampleCommandKey } from '../../src/core/user-commands';
import { settingsMessage } from '../../src/renderer/app-settings';
import { problemsByKey } from '../../src/renderer/settings-form';

const PLATFORMS = ['darwin', 'linux', 'win32'];

/** The commands and the problems (without the file's name) of a list given as the lines below `commands:`. */
function read(lines: string[], platform = 'darwin'): { commands: UserCommand[]; problems: string[] } {
  const state = parseSettings(['commands:', ...lines, ''].join('\n'), platform);
  return { commands: state.commands, problems: state.errors.map((error) => error.replace(/^settings\.yaml: /, '')) };
}

/** What a command with this key (YAML source) gives. */
function readKey(key: string, platform = 'darwin'): { key: string | null; problems: string[] } {
  const { commands, problems } = read(['  - name: X', '    run: x', `    key: ${key}`], platform);
  expect(commands).toHaveLength(1);
  return { key: commands[0]!.key, problems };
}

describe('the commands in settings.yaml', () => {
  it('reads name, key, run and wait; key and wait may be left out', () => {
    expect(read(['  - name: Lazygit', '    key: cmd + g', '    run: lazygit', '  - name: Tests', '    run: npm test && echo ok', '    wait: true', '  - {name: Empty key, run: x, key: , wait: }'])).toEqual({
      commands: [
        { name: 'Lazygit', key: 'Cmd+G', run: 'lazygit', wait: false },
        { name: 'Tests', key: null, run: 'npm test && echo ok', wait: true },
        { name: 'Empty key', key: null, run: 'x', wait: false },
      ],
      problems: [],
    });
  });

  it('gives none for a file without the list, an empty one, and a file that cannot be used', () => {
    for (const text of ['', 'commands:\n', 'commands: []\n', 'commands: ~\n', 'bar:\n  height: 30\n']) expect(parseSettings(text)).toMatchObject({ commands: [], errors: [] });
    expect(parseSettings('commands:\n  - name: A\n    run: a\n run: b\n')).toMatchObject({ commands: [], errors: [expect.stringContaining('the defaults are used')] });
  });

  it('takes the names of modifiers and keys in any case, and writes the key in one form', () => {
    for (const [written, key] of [
      ['Command+Shift+g', 'Cmd+Shift+G'],
      ['shift+CMD+G', 'Cmd+Shift+G'],
      ['Control+Option+Up', 'Ctrl+Alt+Up'],
      ['opt+cmd+space', 'Cmd+Alt+Space'],
      ['Ctrl+enter', 'Ctrl+Enter'],
      ['f5', 'F5'],
      ['Shift+F24', 'Shift+F24'],
      ['Cmd+.', 'Cmd+.'],
      ['Cmd+;', 'Cmd+;'],
      ["Cmd+'", "Cmd+'"],
      ['Cmd+`', 'Cmd+`'],
      ['Cmd+/', 'Cmd+/'],
      ['Cmd+[', 'Cmd+['],
    ] as const) {
      expect(readKey(written), written).toEqual({ key, problems: [] });
    }
  });

  it('refuses a key that does not parse, and one without Cmd, Ctrl or Alt that is no function key', () => {
    for (const written of ['Foo+G', 'CmdOrCtrl+G', 'Cmd+Plus', 'Cmd++', 'Cmd', 'Cmd+Escape', 'Cmd+F25', 'Cmd+Cmd+G', 'Cmd+Command+G', 'GG', 'Cmd+é']) {
      expect(readKey(`'${written}'`), written).toEqual({ key: null, problems: [`command "X": ${JSON.stringify(written)} is not a key (like Cmd+G); the command has no key`] });
    }
    expect(readKey('5')).toEqual({ key: null, problems: ['command "X": its value is not a key (like Cmd+G); the command has no key'] });
    expect(readKey('[Cmd, G]').key).toBeNull();
    expect(readKey('foo', 'linux').problems).toEqual(['command "X": "foo" is not a key (like Ctrl+Shift+G); the command has no key']);
    for (const written of ['g', 'Shift+G', 'Tab', 'Shift+Enter']) expect(readKey(written).problems, written).toEqual([expect.stringMatching(/ needs Cmd, Ctrl or Alt; the command has no key$/)]);
    expect(readKey('g', 'win32').problems).toEqual(['command "X": G needs Ctrl or Alt; the command has no key']);
  });

  it('knows Cmd on macOS only', () => {
    expect(readKey('Cmd+G', 'darwin')).toEqual({ key: 'Cmd+G', problems: [] });
    for (const platform of ['linux', 'win32']) {
      expect(readKey('Cmd+G', platform)).toEqual({ key: null, problems: ['command "X": Cmd+G: Cmd is on macOS only; the command has no key'] });
      expect(readKey('Ctrl+G', platform)).toEqual({ key: 'Ctrl+G', problems: [] });
    }
  });

  it('leaves Mindal its own keys, those of the menu roles, the panes and the sidebar too, however they are written', () => {
    const taken: [string, string[]][] = [
      ['darwin', ['Cmd+T', 'cmd+w', 'Shift+Command+T', 'Cmd+1', 'Cmd+,', 'Cmd+=', 'Cmd+Shift+=', 'Option+Cmd+Right', 'Cmd+C', 'Cmd+Q', 'Cmd+R', 'Cmd+H', 'Alt+Cmd+H', 'Cmd+Z', 'Shift+Cmd+Z', 'Cmd+X', 'Cmd+A', 'Cmd+M', 'Ctrl+Cmd+F']],
      ['linux', ['Ctrl+Shift+T', 'Shift+Ctrl+W', 'Ctrl+Tab', 'Alt+1', 'Ctrl+,', 'Alt+Left', 'Alt+Right', 'Ctrl+Shift+C', 'Ctrl+Shift+Q', 'F11', 'F2']],
      ['win32', ['Ctrl+Alt+Shift+T', 'Alt+Right', 'F11', 'f2']],
    ];
    for (const [platform, keys] of taken) {
      for (const written of keys) expect(readKey(`'${written}'`, platform), `${platform} ${written}`).toEqual({ key: null, problems: [expect.stringMatching(/^command "X": .* is a key of Mindal itself; the command has no key$/)] });
    }
    // What the other systems take is free.
    expect(readKey('F11', 'darwin').key).toBe('F11');
    expect(readKey('F2', 'darwin').key).toBe('F2');
    expect(readKey('Alt+Left', 'darwin').key).toBe('Alt+Left');
    expect(readKey('Ctrl+A', 'linux').key).toBe('Ctrl+A');
  });

  it('gives a key to the first command that has it', () => {
    expect(read(['  - {name: A, run: a, key: Cmd+G}', '  - {name: B, run: b, key: command+g}', '  - {name: C, run: c, key: Cmd+Shift+G}'])).toEqual({
      commands: [
        { name: 'A', key: 'Cmd+G', run: 'a', wait: false },
        { name: 'B', key: null, run: 'b', wait: false },
        { name: 'C', key: 'Cmd+Shift+G', run: 'c', wait: false },
      ],
      problems: ['command "B": Cmd+G is the key of "A" already; the command has no key'],
    });
  });

  it('keeps a command with a wrong wait or an unknown field', () => {
    expect(read(['  - {name: A, run: a, wait: yes, colour: red}'])).toEqual({
      commands: [{ name: 'A', key: null, run: 'a', wait: false }],
      problems: ['command "A": unknown field "colour"; it is ignored', 'command "A": wait must be true or false; false is used'],
    });
  });

  it('leaves out an entry without a usable name or run, or with a name used before, and nothing else', () => {
    const result = read([
      '  - {name: A, run: a}',
      '  - run: b',
      '  - {name: C, Run: c}',
      '  - {name: A, run: other, key: Cmd+G}',
      '  - lazygit',
      '  - {name: 5, run: e}',
      '  - {name: F, run: true}',
      '  - {name: "G\\e[31m", run: g}',
      '  - {}',
      // The entries that were left out hold neither their name nor their key.
      '  - {name: C, run: c, key: Cmd+G}',
    ]);
    expect(result.commands).toEqual([
      { name: 'A', key: null, run: 'a', wait: false },
      { name: 'C', key: 'Cmd+G', run: 'c', wait: false },
    ]);
    expect(result.problems).toEqual([
      'commands[2]: no name; it is left out',
      'command "C": unknown field "Run"; it is ignored',
      'command "C": no run (its command line); it is left out',
      'command "A" (commands[4]): an earlier command has this name; it is left out',
      'commands[5]: not a map with name and run; it is left out',
      'commands[6]: name must be one line of text (in quotes when it is a number or true or false); it is left out',
      'command "F": run must be text (in quotes when it is a number or true or false); it is left out',
      'commands[8]: name must be one line of text (in quotes when it is a number or true or false); it is left out',
      'commands[9]: no name; it is left out',
      'commands[9]: no run (its command line); it is left out',
    ]);
  });

  it('takes no name with a line break or a control character of any kind', () => {
    for (const character of ['\\n', '\\t', '\\x7f', '\\x85', '\\x9b', '\\u2028', '\\u2029']) {
      expect(read([`  - {name: "A${character}B", run: a}`]), character).toEqual({ commands: [], problems: [expect.stringMatching(/^commands\[1\]: name must be one line of text /)] });
    }
  });

  it('changes no other setting by its mistakes, nor the other way round', () => {
    const state = parseSettings('commands: lazygit\nbar:\n  height: 40\n', 'darwin');
    expect(state.values.bar.height).toBe(40);
    expect(state.errors).toEqual(['settings.yaml: commands must be a list of commands (each "- name: …" with its "run: …"); it is ignored']);
    // An alias without its anchor is no list either.
    expect(parseSettings('commands: *x\n').errors).toEqual(state.errors);
    expect(parseSettings('bar:\n  height: 400\ncommands:\n  - {name: A, run: a}\n').commands).toHaveLength(1);
  });

  it('reads aliases one level deep and never expands nested ones', () => {
    expect(read(['  - &a {name: &n A, run: a}', '  - {name: B, run: *n}', '  - *a']).commands.map((c) => [c.name, c.run])).toEqual([['A', 'a'], ['B', 'A']]);
    const lines = [`l0: &l0 [${Array(10).fill('a').join(', ')}]`];
    for (let i = 1; i <= 8; i++) lines.push(`l${i}: &l${i} [${Array(10).fill(`*l${i - 1}`).join(', ')}]`);
    const started = Date.now();
    const state = parseSettings(`${lines.join('\n')}\ncommands:\n  - {name: A, run: *l8}\n  - *l8\n`);
    expect(state.commands).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(parseSettings('commands: &c [*c]\n').commands).toEqual([]);
  });

  it('shows its problems in the message bar and at the top of the settings window', () => {
    const state = parseSettings('commands:\n  - {name: A, run: a, key: G}\n', 'darwin');
    const text = 'settings.yaml: command "A": G needs Cmd, Ctrl or Alt; the command has no key';
    expect(settingsMessage(state)).toBe(text);
    expect(settingsProblems(state)).toEqual([{ key: null, text }]);
    expect(problemsByKey(settingsProblems(state)).general).toEqual([text]);
  });
});

describe('the example of commands in a new file', () => {
  it('is commented out, and gives two commands without a problem on its system', () => {
    expect(DEFAULT_SETTINGS_TEXT).toBe(defaultSettingsText(process.platform));
    for (const platform of PLATFORMS) {
      const text = defaultSettingsText(platform);
      expect(parseSettings(text, platform)).toMatchObject({ commands: [], errors: [] });
      const start = text.indexOf('# commands:');
      const uncommented = text.slice(0, start) + text.slice(start).replace(/^# /gm, '');
      expect(parseSettings(uncommented, platform)).toMatchObject({
        errors: [],
        commands: [
          { name: 'Lazygit', key: exampleCommandKey(platform), run: 'lazygit', wait: false },
          { name: 'Tests', key: null, run: 'npm test', wait: true },
        ],
      });
    }
  });
});

describe('setSettingInText with commands in the file', () => {
  const LONG = `npm run build -- --mode production ${'--flag value '.repeat(20)}&& echo "done"`;
  const COMMANDS = [
    'commands:   # mine',
    '    -   name:   Lazygit      # git',
    '        key:  Cmd+G',
    "        run: 'lazygit'",
    '    # the tests',
    '    -   name: "Tests"',
    `        run: ${LONG}`,
    '        wait:   true',
    '    -   name: Script',
    '        run: |',
    '            echo one',
    '            echo two',
    '',
    '',
  ].join('\n');

  /** Sets a value and checks that the edit is one place in the text: what is before and after it is as it was. */
  function set(text: string, key: string, value: string, expected: string): void {
    const edited = setSettingInText(text, key, value);
    expect(edited).toBe(expected);
    expect(parseSettings(edited).commands).toEqual(parseSettings(text).commands);
  }

  it('changes a value there is, whatever is in its place', () => {
    set(`bar:\n    height:   30   # tall\n${COMMANDS}`, 'bar.height', '31', `bar:\n    height:   31   # tall\n${COMMANDS}`);
    set(`${COMMANDS}bar:\n  height:     # tall\n  color:   red\n`, 'bar.height', '31', `${COMMANDS}bar:\n  height: 31  # tall\n  color:   red\n`);
    set(`bar:\n  height:\n${COMMANDS}`, 'bar.height', '31', `bar:\n  height: 31\n${COMMANDS}`);
    set(`restore:\n  commands:\n    - claude\n    - aider\n\n${COMMANDS}`, 'restore.commands', 'codex', `restore:\n  commands: [codex]\n\n${COMMANDS}`);
    // The list at its key's own indentation, and comments between the two.
    set(`restore:\n  commands: # mine\n  - claude\n  - aider\n${COMMANDS}`, 'restore.commands', 'codex', `restore:\n  commands: [codex] # mine\n${COMMANDS}`);
    set(`restore:\r\n  commands:\r\n  # mine\r\n  - claude\r\n${COMMANDS}`, 'restore.commands', 'codex', `restore:\r\n  commands: [codex]\r\n  # mine\r\n${COMMANDS}`);
    set(`terminal:\n  font-family: |\n    Menlo\n  theme:   dark\n${COMMANDS}`, 'terminal.font-family', 'Monaco', `terminal:\n  font-family: "Monaco"\n  theme:   dark\n${COMMANDS}`);
    set(`x: &h 20\nbar:\n  height: *h  # shared\n${COMMANDS}`, 'bar.height', '31', `x: &h 20\nbar:\n  height: 31  # shared\n${COMMANDS}`);
  });

  it('adds a missing setting below the others of its section, and a missing section at the end', () => {
    set(`bar:\n    height:   30   # tall\n    # more\n\n${COMMANDS}`, 'bar.color', '#fff', `bar:\n    height:   30   # tall\n    color: "#fff"\n    # more\n\n${COMMANDS}`);
    set(`bar:\n  height:\n${COMMANDS}`, 'bar.font-size', '14', `bar:\n  height:\n  font-size: 14\n${COMMANDS}`);
    set(`bar:   # the bar\n${COMMANDS}`, 'bar.height', '31', `bar:   # the bar\n  height: 31\n${COMMANDS}`);
    set(`bar: ~ # the bar\n${COMMANDS}`, 'bar.height', '31', `bar: # the bar\n  height: 31\n${COMMANDS}`);
    set(COMMANDS, 'terminal.theme', 'light', `${COMMANDS}terminal:\n  theme: "light"\n`);
    // A byte order mark is no indentation.
    set(`\uFEFF${COMMANDS}`, 'bar.height', '31', `\uFEFF${COMMANDS}bar:\n  height: 31\n`);
    set(`\uFEFFbar:\n${COMMANDS}`, 'bar.height', '31', `\uFEFFbar:\n  height: 31\n${COMMANDS}`);
    // The last line has no line break of its own; the file ends with a document marker; Windows line ends.
    set('commands:\n  - {name: A,   run: a}', 'bar.height', '31', 'commands:\n  - {name: A,   run: a}\nbar:\n  height: 31\n');
    set('commands:\n  - {name: A,   run: a}\n...\n', 'bar.height', '31', 'commands:\n  - {name: A,   run: a}\nbar:\n  height: 31\n...\n');
    const windows = COMMANDS.replaceAll('\n', '\r\n');
    set(windows, 'bar.height', '31', `${windows}bar:\r\n  height: 31\r\n`);
    set(`bar:\r\n  height: 30 # tall\r\n${windows}`, 'bar.font-size', '14', `bar:\r\n  height: 30 # tall\r\n  font-size: 14\r\n${windows}`);
  });

  it('edits maps in braces', () => {
    const list = 'commands: [{name: A,   run: a}]';
    set(`{${list}}\n`, 'bar.height', '31', `{${list}, bar: {height: 31}}\n`);
    set(`{bar: , ${list}}\n`, 'bar.height', '31', `{bar: {height: 31} , ${list}}\n`);
    set(`bar: {font-size:  14 }\n${COMMANDS}`, 'bar.height', '31', `bar: {font-size:  14, height: 31 }\n${COMMANDS}`);
    set(`bar: {}\n${COMMANDS}`, 'bar.height', '31', `bar: {height: 31}\n${COMMANDS}`);
  });

  it('refuses an edit that would change the commands, and one that it cannot make without rewriting them', () => {
    const refusal = (text: string, key: string, value: string): MindalError => {
      try {
        setSettingInText(text, key, value);
      } catch (error) {
        return error as MindalError;
      }
      throw new Error('not refused');
    };
    expect(refusal('terminal:\n  shell: &s zsh\ncommands:\n  - name: Shell\n    run: *s\n', 'terminal.shell', 'fish')).toMatchObject({
      code: 'invalid_params',
      message: 'settings.yaml: terminal.shell shares its value with commands (a YAML anchor); edit the file by hand; settings.yaml was not changed',
    });
    expect(refusal('? bar\n: ? height\n  : 30\ncommands: []\n', 'bar.color', '#fff')).toMatchObject({
      code: 'invalid_params',
      message: 'settings.yaml: bar.color cannot be changed without rewriting commands; edit the file by hand; settings.yaml was not changed',
    });
    // The same layout without commands is written anew, as before.
    expect(parseSettings(setSettingInText('? bar\n: ? height\n  : 30\n', 'bar.color', '#fff')).values.bar).toMatchObject({ height: 30, color: '#fff' });
  });

  it('keeps the commented-out example of a new file through every kind of edit', () => {
    const example = DEFAULT_SETTINGS_TEXT.slice(DEFAULT_SETTINGS_TEXT.indexOf('# Your own commands'));
    let text = DEFAULT_SETTINGS_TEXT.replace(/^ {2}theme: .*\n/m, '').replace(/^notifications:\n(?: .*\n)+/m, '');
    text = setSettingInText(text, 'terminal.theme', 'light');
    text = setSettingInText(text, 'notifications.sound', 'true');
    text = setSettingInText(text, 'bar.height', '31');
    expect(text).toContain(example);
    expect(parseSettings(text)).toMatchObject({ errors: [], values: { terminal: { theme: 'light' }, notifications: { sound: true }, bar: { height: 31 } } });
  });
});
