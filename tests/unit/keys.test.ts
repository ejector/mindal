import { describe, expect, it } from 'vitest';
import { KEY_NAMES, keySequence, parseKey } from '../../src/core/keys';
import { MindalError } from '../../src/core/protocol';

describe('keySequence', () => {
  it('maps the named keys', () => {
    const expected: Record<string, string> = {
      enter: '\r',
      tab: '\t',
      esc: '\x1b',
      backspace: '\x7f',
      delete: '\x1b[3~',
      up: '\x1b[A',
      down: '\x1b[B',
      right: '\x1b[C',
      left: '\x1b[D',
      home: '\x1b[H',
      end: '\x1b[F',
      pgup: '\x1b[5~',
      pgdn: '\x1b[6~',
      space: ' ',
    };
    expect(Object.keys(expected).sort()).toEqual([...KEY_NAMES].sort());
    for (const [name, bytes] of Object.entries(expected)) expect(keySequence(name)).toBe(bytes);
  });

  it('sends ESC O for arrows and Home/End in application cursor mode', () => {
    const app = { applicationCursorKeys: true };
    expect(['up', 'down', 'right', 'left', 'home', 'end'].map((k) => keySequence(k, app))).toEqual([
      '\x1bOA',
      '\x1bOB',
      '\x1bOC',
      '\x1bOD',
      '\x1bOH',
      '\x1bOF',
    ]);
    expect(keySequence('enter', app)).toBe('\r');
  });

  it('maps ctrl+<letter> to control characters, case-insensitively', () => {
    expect(keySequence('ctrl+a')).toBe('\x01');
    expect(keySequence('ctrl+c')).toBe('\x03');
    expect(keySequence('Ctrl+D')).toBe('\x04');
    expect(keySequence('ctrl+z')).toBe('\x1a');
    expect(keySequence(' ENTER ')).toBe('\r');
  });

  it('rejects unknown keys with invalid_params', () => {
    for (const bad of ['', 'f1', 'ctrl+1', 'ctrl+', 'ctrl+ab', 'alt+x', 'return']) {
      try {
        keySequence(bad);
        expect.unreachable(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(MindalError);
        expect((error as MindalError).code).toBe('invalid_params');
        expect((error as MindalError).message).toContain(`Unknown key: ${bad}`);
      }
    }
  });
});

describe('parseKey', () => {
  it('normalizes known keys and rejects unknown ones', () => {
    expect(parseKey(' Enter ')).toBe('enter');
    expect(parseKey('CTRL+C')).toBe('ctrl+c');
    for (const name of KEY_NAMES) expect(parseKey(name)).toBe(name);
    for (const bad of ['', 'f1', 'ctrl+1', 'ctrl+', 'ctrl+ab', 'alt+x', 'return']) expect(parseKey(bad)).toBeNull();
  });
});
