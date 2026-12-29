// The settings window's form (`src/renderer/settings-form.ts`): its fields, a value as a field
// shows it, a field's input as `app.setSetting` takes it, problems by key, refusals about the
// file, what Enter or leaving a field writes, the theme list.
import { describe, expect, it } from 'vitest';
import { parseSettings, setSettingInText } from '../../src/core/settings';
import { sameValue, SETTINGS } from '../../src/core/settings-table';
import {
  FORM_FIELDS,
  fieldText,
  confirmWrite,
  fileRefusal,
  fullHex,
  problemsByKey,
  refusalOutdated,
  SETTINGS_FORM,
  themeChoices,
  valueText,
  type FieldInput,
  type FormField,
} from '../../src/renderer/settings-form';

function field(key: string): FormField {
  const found = FORM_FIELDS.find((f) => f.key === key);
  if (!found) throw new Error(`no field ${key}`);
  return found;
}

/** What the page's control would hold for a field showing `text`. */
function inputFor(f: FormField, text: string): FieldInput {
  if (f.kind === 'checkbox') return text === 'true';
  if (f.kind === 'statuses') return text === '' ? [] : text.split(', ');
  return text;
}

describe('SETTINGS_FORM', () => {
  it('has the groups in order', () => {
    expect(SETTINGS_FORM.map((g) => g.title)).toEqual(['Terminal', 'Session bar', 'Notifications', 'Restore']);
    expect(SETTINGS_FORM.map((g) => g.fields.map((f) => f.key))).toEqual([
      ['terminal.font-family', 'terminal.font-size', 'terminal.theme', 'terminal.shell'],
      ['bar.height', 'bar.font-size', 'bar.color'],
      ['notifications.statuses', 'notifications.sound'],
      ['restore.enabled', 'restore.commands'],
    ]);
  });

  it('has exactly one field for every setting, with its spec', () => {
    for (const spec of SETTINGS) {
      const fields = FORM_FIELDS.filter((f) => f.key === spec.key);
      expect(fields, spec.key).toHaveLength(1);
      expect(fields[0]!.spec).toBe(spec);
    }
    expect(FORM_FIELDS).toHaveLength(SETTINGS.length);
  });

  it('gives each field a label, a description and the control of its kind', () => {
    for (const f of FORM_FIELDS) {
      expect(f.label, f.key).not.toBe('');
      expect(f.description, f.key).not.toBe('');
    }
    expect(FORM_FIELDS.map((f) => [f.key, f.kind])).toEqual([
      ['terminal.font-family', 'text'],
      ['terminal.font-size', 'number'],
      ['terminal.theme', 'theme'],
      ['terminal.shell', 'text'],
      ['bar.height', 'number'],
      ['bar.font-size', 'number'],
      ['bar.color', 'color'],
      ['notifications.statuses', 'statuses'],
      ['notifications.sound', 'checkbox'],
      ['restore.enabled', 'checkbox'],
      ['restore.commands', 'text'],
    ]);
  });

  it('shows the range of number and colour fields', () => {
    expect(field('bar.height').range).toBe('20–48 px');
    expect(field('bar.font-size').range).toBe('9–20 px');
    expect(field('terminal.font-size').range).toBe('6–48 px');
    expect(field('bar.color').range).toBe('#rgb or #rrggbb');
    expect(field('terminal.theme').range).toBeNull();
    // Number fields have limits, which their range shows.
    for (const f of FORM_FIELDS.filter((f) => f.kind === 'number')) {
      expect(f.spec.min, f.key).toBeTypeOf('number');
      expect(f.spec.max, f.key).toBeTypeOf('number');
    }
  });
});

describe('fieldText', () => {
  it('shows numbers, booleans and strings as text', () => {
    expect(fieldText(field('bar.height'), 28)).toBe('28');
    expect(fieldText(field('notifications.sound'), true)).toBe('true');
    expect(fieldText(field('terminal.theme'), 'light')).toBe('light');
    expect(fieldText(field('terminal.font-family'), '"Fira Code", monospace')).toBe('"Fira Code", monospace');
  });

  it('shows a list as `a, b` and the empty list as nothing', () => {
    expect(fieldText(field('restore.commands'), ['claude', 'ssh'])).toBe('claude, ssh');
    expect(fieldText(field('restore.commands'), [])).toBe('');
    expect(fieldText(field('notifications.statuses'), ['blocked', 'done'])).toBe('blocked, done');
  });

  it('shows a colour as #rrggbb, the colour picker’s form', () => {
    expect(fieldText(field('bar.color'), '#fff')).toBe('#ffffff');
    expect(fieldText(field('bar.color'), '#1a2B3c')).toBe('#1a2b3c');
    expect(fullHex('#AbC')).toBe('#aabbcc');
    expect(fullHex('red')).toBe('red');
  });
});

describe('valueText', () => {
  it('sends numbers and colours as typed, without spaces around them', () => {
    expect(valueText(field('bar.height'), ' 30 ')).toBe('30');
    expect(valueText(field('bar.height'), '99')).toBe('99');
    expect(valueText(field('bar.color'), '#FFF ')).toBe('#FFF');
  });

  it('sends a checkbox as true or false', () => {
    expect(valueText(field('restore.enabled'), true)).toBe('true');
    expect(valueText(field('notifications.sound'), false)).toBe('false');
  });

  it('joins a list by commas, nothing for the empty list', () => {
    expect(valueText(field('restore.commands'), 'claude, ssh')).toBe('claude,ssh');
    expect(valueText(field('restore.commands'), ' claude ,, ssh , ')).toBe('claude,ssh');
    expect(valueText(field('restore.commands'), '  ')).toBe('');
    // Words without commas stay one item, which the setting refuses (with its message).
    expect(valueText(field('restore.commands'), 'claude ssh')).toBe('claude ssh');
  });

  it('sends the checked statuses in their order', () => {
    expect(valueText(field('notifications.statuses'), ['done', 'blocked'])).toBe('blocked,done');
    expect(valueText(field('notifications.statuses'), ['done'])).toBe('done');
    expect(valueText(field('notifications.statuses'), [])).toBe('');
  });

  it('sends the font list and the theme as they are', () => {
    expect(valueText(field('terminal.font-family'), '"Fira Code", monospace')).toBe('"Fira Code", monospace');
    expect(valueText(field('terminal.theme'), 'solarized')).toBe('solarized');
  });

  it('turns the value a field shows back into the same value', () => {
    const examples: Record<string, unknown[]> = {
      'restore.commands': [['claude'], ['claude', 'ssh'], []],
      'notifications.statuses': [[], ['blocked'], ['blocked', 'done']],
      'bar.color': ['#d4d4d4', '#fff'],
    };
    for (const f of FORM_FIELDS) {
      for (const value of [f.spec.default, ...(examples[f.key] ?? [])]) {
        const shown = fieldText(f, value as never);
        const back = f.spec.fromText(valueText(f, inputFor(f, shown)));
        expect(back, `${f.key} ${JSON.stringify(value)}`).toBeDefined();
        const expected = f.spec.check(value)!;
        expect(sameValue(back!, f.kind === 'color' ? fullHex(expected as string) : expected), `${f.key} ${JSON.stringify(value)}`).toBe(true);
      }
    }
  });
});

describe('problemsByKey', () => {
  it('groups the problems by setting and keeps the rest for the top', () => {
    const problems = problemsByKey([
      { key: 'bar.color', text: 'settings.yaml: bar.color must be a hex colour; #d4d4d4 is used' },
      { key: null, text: 'settings.yaml: unknown key bar.colour' },
      { key: 'terminal.theme', text: 'themes/solarized.json: not found' },
      { key: 'bar.color', text: 'second' },
      { key: 'no.such', text: 'a key the window has no field for' },
    ]);
    expect(problems.general).toEqual(['settings.yaml: unknown key bar.colour', 'a key the window has no field for']);
    expect([...problems.byKey]).toEqual([
      ['bar.color', ['settings.yaml: bar.color must be a hex colour; #d4d4d4 is used', 'second']],
      ['terminal.theme', ['themes/solarized.json: not found']],
    ]);
  });

  it('gives nothing for no problems', () => {
    expect(problemsByKey([])).toEqual({ general: [], byKey: new Map() });
  });
});

/** The message `setSettingInText` refuses `value` with in `text`. */
function refusal(text: string, key: string, value: string): string {
  try {
    setSettingInText(text, key, value);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`${key}: ${value} was written`);
}

/** The file's problems about no one setting, as the window shows them at the top. */
function general(text: string): string[] {
  return problemsByKey(parseSettings(text).errors.map((problem) => ({ key: null, text: problem }))).general;
}

describe('fileRefusal and refusalOutdated', () => {
  const broken = 'bar:\n  x: [\n';
  const notMap = '- a\n- b\n';
  const sectionNotMap = 'bar: 3\n';
  const anchored = 'bar:\n  height: &h 20\n  font-size: *h\n';

  it('tells a refusal about the file from one about the value', () => {
    expect(fileRefusal(refusal(broken, 'bar.height', '33'))).toBe(true);
    expect(fileRefusal(refusal(notMap, 'bar.height', '33'))).toBe(true);
    expect(fileRefusal(refusal(sectionNotMap, 'bar.height', '33'))).toBe(true);
    expect(fileRefusal(refusal('bar:\n  height: 28\n', 'bar.height', '99'))).toBe(false);
    expect(fileRefusal(refusal('', 'bar.height', 'abc'))).toBe(false);
  });

  it('takes a value shared through a YAML anchor for a refusal about the setting, kept while the file is', () => {
    const message = refusal(anchored, 'bar.height', '30');
    expect(message).toContain('a YAML anchor');
    expect(message).toMatch(/settings\.yaml was not changed$/);
    expect(fileRefusal(message)).toBe(false);
    expect(refusalOutdated(message, general(anchored), 'bar.height')).toBe(false);
  });

  it('keeps a file refusal while the file still refuses writes', () => {
    for (const text of [broken, notMap, sectionNotMap]) {
      expect(refusalOutdated(refusal(text, 'bar.height', '33'), general(text), 'bar.height'), text).toBe(false);
    }
    // Broken YAML fixed, but the setting's section is not a map: still refused.
    expect(refusalOutdated(refusal(broken, 'bar.height', '33'), general(sectionNotMap), 'bar.height')).toBe(false);
  });

  it('drops a file refusal once the file is fixed, even with other problems left', () => {
    const message = refusal(broken, 'bar.height', '33');
    expect(refusalOutdated(message, general('bar:\n  height: 28\n'), 'bar.height')).toBe(true);
    expect(refusalOutdated(message, [], 'bar.height')).toBe(true);
    const unknownKey = general('bar:\n  colour: red\n');
    expect(unknownKey).toHaveLength(1);
    expect(refusalOutdated(message, unknownKey, 'bar.height')).toBe(true);
  });

  it('drops a section refusal once its section is fixed, while another section is still not a map', () => {
    const both = 'bar: 3\nterminal: 4\n';
    const barRefusal = refusal(both, 'bar.height', '33');
    const terminalRefusal = refusal(both, 'terminal.font-size', '14');
    const barFixed = general('bar:\n  height: 28\nterminal: 4\n');
    expect(barFixed).toHaveLength(1);
    expect(refusalOutdated(barRefusal, barFixed, 'bar.height')).toBe(true);
    expect(refusalOutdated(terminalRefusal, barFixed, 'terminal.font-size')).toBe(false);
  });

  it('never drops a refusal about the value', () => {
    expect(refusalOutdated(refusal('', 'bar.height', '99'), [], 'bar.height')).toBe(false);
  });
});

describe('confirmWrite', () => {
  const state = { text: '33', shown: '28', sending: null, changePending: false, unconfirmedProblems: false };

  it('writes text the file does not hold, and the value shown to fix a problem', () => {
    expect(confirmWrite(state)).toBe('unsaved');
    expect(confirmWrite({ ...state, text: '28', unconfirmedProblems: true })).toBe('fix');
    expect(confirmWrite({ ...state, text: '28' })).toBe('none');
  });

  it('writes nothing while a change is to come', () => {
    expect(confirmWrite({ ...state, changePending: true })).toBe('none');
    expect(confirmWrite({ ...state, text: '28', changePending: true, unconfirmedProblems: true })).toBe('none');
  });

  it('writes nothing for text being written already: Tab fires change, then blur', () => {
    // `change` reset the text at focus and sent '33'; its answer has not come yet.
    expect(confirmWrite({ ...state, sending: '33' })).toBe('none');
    expect(confirmWrite({ ...state, text: '28', sending: '28', unconfirmedProblems: true })).toBe('none');
    // Other text than the one being written is written.
    expect(confirmWrite({ ...state, text: '34', sending: '33' })).toBe('unsaved');
  });
});

describe('themeChoices', () => {
  it('lists dark, light and the theme files', () => {
    expect(themeChoices(['nord', 'solarized'], 'dark')).toEqual([
      { value: 'dark', label: 'Dark' },
      { value: 'light', label: 'Light' },
      { value: 'nord', label: 'nord' },
      { value: 'solarized', label: 'solarized' },
    ]);
    expect(themeChoices(['nord'], 'nord').map((c) => c.value)).toEqual(['dark', 'light', 'nord']);
  });

  it('adds the current value when its file is missing', () => {
    expect(themeChoices([], 'gone')).toEqual([
      { value: 'dark', label: 'Dark' },
      { value: 'light', label: 'Light' },
      { value: 'gone', label: 'gone (missing)' },
    ]);
  });
});
