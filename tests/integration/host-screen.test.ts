// The screen that `mindal-host` keeps, beside xterm.js, which is what the window shows: the same
// replies to queries, and the same screen after it was given back at any point of the output.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DARK_THEME, LIGHT_THEME, type TerminalTheme } from '../../src/core/terminal-theme';
import { differences, HISTORY, HostScreen, XtermScreen } from '../screen-check';

const hosts: HostScreen[] = [];
function hostScreen(cols: number, rows: number): HostScreen {
  const host = new HostScreen(cols, rows);
  hosts.push(host);
  return host;
}
afterEach(() => {
  for (const host of hosts.splice(0)) host.end();
});

/** A new xterm.js that got what the host gives a window. */
async function restored(host: HostScreen, { terminal }: XtermScreen): Promise<XtermScreen> {
  const copy = new XtermScreen(terminal.cols, terminal.rows);
  await copy.write(await host.window());
  return copy;
}

describe('replies', () => {
  const modes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 20, 25, 40, 45, 47, 66, 67, 69, 1000, 1002, 1003, 1004, 1005, 1006, 1007];
  modes.push(1015, 1016, 1047, 1048, 1049, 2004, 2026, 2027, 2031, 2048, 9001);
  const settings = ['"q', '"p', 'r', 'm', ' q', 's', 't', ''].map((name) => `\x1bP$q${name}\x1b\\`);
  const ANSWERED = [
    '\x1b[c', '\x1b[0c', '\x1b[>c', '\x1b[>0c', '\x1b[5n', '\x1b[6n', '\x1b[?6n', '\u009bc', '\x1b[\r6n', ...settings,
    '\x1b]4;1;?\x07', '\x1b]4;1;?;200;?;2;?\x1b\\', '\x1b]10;?\x07', '\x1b]11;?\x1b\\', '\x1b]12;?\u009c', '\x1b]10;?;?;?\x07',
    ...modes.flatMap((mode) => [`\x1b[?${mode}$p`, `\x1b[${mode}$p`]),
  ];
  const NOT_ANSWERED = [
    '\x1b[?u', '\x1b[>q', '\x1b[>0q', '\x1b[=c', '\x1b[1c', '\x1b[>1c', '\x1b[?15n', '\x1b[?25n', '\x1b[?26n', '\x1b[?53n', '\x1b[?996n',
    '\x1b[14t', '\x1b[16t', '\x1b[18t', '\x1b[21t', '\x1b[x', '\x1b[?4m', '\x1b[>4;?m', '\x1bZ', '\x05', '\x1bP+q544e\x1b\\',
    '\x1b]4;256;?\x07', '\x1b]13;?\x07', '\x1b]17;?\x07', '\x1b]19;?\x07', '\x1b]52;c;?\x07', '\x1b]21;foreground=?\x07', '\x1b]66;s=2;a\x07',
    '\x1b_Gi=1,a=q,s=1,v=1;AAAA\x1b\\', '\x1b]11;?\x18', '\x1b[6\x18n',
  ];
  /** What a program did before it asks. */
  const STATES = [
    '',
    `text\r\n${'x'.repeat(40)}`,
    `${modes.filter((mode) => mode !== 1049).map((mode) => `\x1b[?${mode}h`).join('')}\x1b[4;20h`,
    '\x1b[?1049h\x1b[3;8r\x1b[?6h\x1b[2;5H\x1b[1"q\x1b[5 q\x1b[1;31m',
    '\x1b]4;1;#123456;2;rgb:a/b/c\x07\x1b]10;#fff\x07\x1b]11;rgb:1000/2000/3000\x07\x1b]12;red\x07',
    '\x1b]4;1;#123456\x07\x1b]104;1\x07\x1b]11;#123456\x07\x1b]111\x07\x1b[?1000;1006;2004h\x1b[?25;7l\x1bc',
    '\x1b[?1;1003;2004h\x1b[?25l\x1b[2;4r\x1b[!p',
  ];

  async function compare(state: string, theme?: TerminalTheme): Promise<void> {
    const host = hostScreen(40, 10);
    const window = new XtermScreen(40, 10, theme && (() => theme));
    if (theme) host.setTheme(theme);
    host.write(state);
    await window.write(state);
    for (const query of [...ANSWERED, ...NOT_ANSWERED]) {
      host.write(query);
      await window.write(query);
      const [actual, expected] = [await host.replies(), window.replies()];
      expect.soft(actual, JSON.stringify([state, query])).toBe(expected);
      expect.soft(expected !== '', `${JSON.stringify(query)} is answered`).toBe(ANSWERED.includes(query));
    }
  }

  it('are those of xterm.js', async () => {
    for (const state of STATES) await compare(state);
  });

  it('have the colours of the theme', async () => {
    for (const theme of [DARK_THEME, LIGHT_THEME]) for (const state of STATES.slice(3, 6)) await compare(state, theme);
    const host = hostScreen(40, 10);
    host.setTheme({ ...DARK_THEME, background: '#102030', red: '#405060' });
    host.write('\x1b]11;?\x07\x1b]4;1;?\x07');
    expect(await host.replies()).toBe('\x1b]11;rgb:1010/2020/3030\x1b\\\x1b]4;1;rgb:4040/5050/6060\x1b\\');
  });
});

describe('the screen given back', () => {
  const folder = join(import.meta.dirname, '..', '..', 'host', 'check', 'recordings');
  const CUTS = 24;

  const isWrapMark = (difference: string): boolean => difference.includes('wrapped is');

  /**
   * The two may differ in the marks of wrapped rows, where a program wrote over the place at which
   * a line wraps. After a resize they may also differ in rows: xterm.js drops those below the
   * cursor when the window gets lower, libghostty-vt keeps them.
   */
  function expectSame(expected: XtermScreen, actual: XtermScreen, resized: boolean, when: string): void {
    const found = differences(expected, actual).filter((difference) => !isWrapMark(difference));
    if (!resized || found.length === 0) return expect(found, when).toEqual([]);
    const kept = actual.text().split('\n');
    let at = 0;
    const lost = expected.text().split('\n').filter((line) => {
      const found = kept.indexOf(line, at);
      if (found >= 0) at = found + 1;
      return found < 0;
    });
    expect(lost, `${when}: lines that are gone (${found[0]})`).toEqual([]);
  }

  it.each(readdirSync(folder))('%s is what xterm.js shows, at once and after the rest', async (file) => {
    const { cols, rows, events } = JSON.parse(readFileSync(join(folder, file), 'utf8')) as { cols: number; rows: number; events: (string | [number, number])[] };
    const host = hostScreen(cols, rows);
    const window = new XtermScreen(cols, rows);
    const steps = events.map((event) => (typeof event === 'string' ? Buffer.from(event) : event));
    const size = steps.reduce((sum, step) => sum + (Buffer.isBuffer(step) ? step.length : 0), 0);
    const copies: { copy: XtermScreen; when: string; resized: boolean }[] = [];
    let resized = false;
    let written = 0;
    for (const step of steps) {
      if (!Buffer.isBuffer(step)) {
        host.resize(...step);
        for (const { terminal } of [window, ...copies.map(({ copy }) => copy)]) terminal.resize(...step);
        resized = true;
        continue;
      }
      for (let start = 0; start < step.length;) {
        // Cut anywhere, also inside a sequence or a character.
        const end = Math.min(step.length, start + Math.ceil(size / CUTS));
        const part = step.subarray(start, end);
        host.write(part);
        await Promise.all([window, ...copies.map(({ copy }) => copy)].map((screen) => screen.write(part)));
        [start, written] = [end, written + part.length];
        const when = `cut after ${written} bytes`;
        const copy = await restored(host, window);
        expectSame(window, copy, resized, when);
        if (!resized) {
          // A line that wraps in one of them only is one line there and two in the other.
          const sameLines = !differences(window, copy).some(isWrapMark);
          const lines = (text: string): string => (sameLines ? text : text.replace(/\s+/g, ''));
          expect(lines(await host.text()), `text ${when}`).toBe(lines(window.text()));
        }
        copies.push({ copy, when, resized });
      }
    }
    expect(await host.replies()).toBe(window.replies());
    // A copy made after the resize began with the rows that xterm.js drops.
    for (const { copy, when, resized } of copies) expectSame(window, copy, resized, `the end after a ${when}`);
  });

  it('has the last 10,000 lines of the history', async () => {
    const host = hostScreen(80, 24);
    const window = new XtermScreen(80, 24);
    const lines = Array.from({ length: HISTORY + 2_500 }, (_, i) => `\x1b[3${i % 8}mline ${i} \x1b[1;4${i % 7}mof a build log\x1b[0m\r\n`).join('');
    host.write(lines);
    await window.write(lines);
    expect(differences(window, await restored(host, window))).toEqual([]);
    expect(await host.text()).toBe(window.text());
  });

  it('keeps wrapped lines whole where a part of them was erased', async () => {
    const host = hostScreen(20, 6);
    const window = new XtermScreen(20, 6);
    const output = 'one\r\n0123456789012345678901234\x1b[1K9\r\n\r\n\x1b[5;20H語\x1b[1;4r\x1b[6;12H0123456789ab';
    host.write(output);
    await window.write(output);
    const found = differences(window, await restored(host, window));
    expect(found.filter((difference) => !isWrapMark(difference))).toEqual([]);
  });
});

describe('the history for a new session', () => {
  it('is the normal screen without modes, with the cursor below the text', async () => {
    const host = hostScreen(40, 10);
    host.write('one\r\n\x1b[31mtwo\x1b[0m\r\n$ vim\x1b[?1h\x1b[?2004h\x1b[?25l\x1b[?1049h\x1b[2J\x1b[Hin vim');
    const next = new XtermScreen(40, 10);
    await next.write(await host.history());
    await next.write('\r\nnext');
    expect(next.text()).toBe('one\ntwo\n$ vim\nnext');
    expect(next.terminal.modes).toEqual(new XtermScreen(40, 10).terminal.modes);
    expect(await host.text()).toBe('in vim');
  });

  it('does not put new text over what is below the cursor', async () => {
    const host = hostScreen(40, 10);
    host.write('one\r\ntwo\r\nthree\x1b[1;2H');
    const next = new XtermScreen(40, 10);
    await next.write(await host.history());
    await next.write('\r\nnext');
    expect(next.text()).toBe('one\ntwo\nthree\nnext');
  });
});
