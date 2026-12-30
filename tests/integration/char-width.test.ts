// The widths of characters in Mindal's terminals beside those of libghostty-vt, the terminal in
// `mindal-host`: every character alone and next to others, and emoji sequences at every column.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useCharWidths } from '../../src/core/char-width';
import { differences, HostScreen, XtermScreen } from '../screen-check';
import { FROM, HostClient, startHost, TO } from '../host-process';
import { sanitizedEnv } from '../test-env';

const hosts: HostScreen[] = [];
function hostScreen(cols: number, rows: number): HostScreen {
  const host = new HostScreen(cols, rows);
  hosts.push(host);
  return host;
}
afterEach(() => {
  for (const host of hosts.splice(0)) host.end();
});

type Provider = Parameters<Parameters<typeof useCharWidths>[0]['unicode']['register']>[0];
let provider!: Provider;
useCharWidths({ unicode: { register: (given) => (provider = given), activeVersion: '' } });

const CHARACTERS = 0x110000;
const hex = (characters: readonly number[]): string => characters.map((character) => `U+${character.toString(16)}`).join(' ');
const width = (properties: number): number => (properties >> 1) & 3;

describe('every character', () => {
  /** What differs for `make(c)` of every character: which characters share the first cell, and its width. */
  async function compare(make: (character: number) => number[]): Promise<string[]> {
    const size = make(0).length + 1;
    const sequences = new Uint32Array(CHARACTERS * size).fill(0xffffffff);
    for (let c = 0; c < CHARACTERS; c++) sequences.set(make(c), c * size);
    const answer = await hostScreen(80, 24).measure(sequences);
    const wrong: string[] = [];
    for (let c = 0; c < CHARACTERS; c++) {
      const characters = make(c);
      // The library's function would join these; its terminal does not.
      if (characters.indexOf(c) > 0 && c <= 0xff) continue;
      // No cell begins with one that has no width.
      if (characters.length > 1 && provider.wcwidth(characters[0]!) === 0) continue;
      const [count, columns] = [answer[2 * c]!, answer[2 * c + 1]!];
      let properties = provider.charProperties(characters[0]!, 0);
      let right = characters.length > 1 || provider.wcwidth(c) === columns;
      for (const character of characters.slice(1, count)) {
        properties = provider.charProperties(character, properties);
        right &&= (properties & 1) === 1;
      }
      right &&= width(properties) === columns;
      if (count < characters.length) {
        // The next one gets a cell of its own, or changes nothing when it has no width.
        const next = provider.charProperties(characters[count]!, properties);
        right &&= provider.wcwidth(characters[count]!) === 0 ? next === (properties | 1) : (next & 1) === 0;
      }
      if (!right && wrong.length < 20) wrong.push(hex(characters));
    }
    return wrong;
  }

  it('has the width that the library gives it', async () => {
    expect(await compare((c) => [c])).toEqual([]);
  });

  // What a cell may hold, one of each kind: the last character and what is before it both matter.
  const CELLS = [
    [0x61], [0x31], [0x4e00], [0x600], [0x1f1e6], [0x1f1e6, 0x1f1e7], [0x903], [0x1100], [0x1100, 0x1160], [0x1100, 0x1160, 0x11a8],
    [0xac00], [0xac01], [0x915], [0x915, 0x94d], [0x915, 0x94d, 0x200d], [0x915, 0x94d, 0x200c], [0x1cf5], [0x2764], [0x2764, 0xfe0f],
    [0x261d], [0x1f44d, 0x1f3fb], [0x1f468, 0x200d], [0x1f468, 0x1f3fb, 0x200d], [0x1f468, 0x200d, 0x200d], [0x61, 0x200d], [0x65, 0x301],
  ];
  it.each(CELLS.map((cell) => [hex(cell), cell] as const))('joins %s as the library does', async (_, cell) => {
    expect(await compare((c) => [...cell, c])).toEqual([]);
  });

  it.each([[0x4e00], [0xfe0f], [0xfe0e], [0x301], [0x903], [0x915], [0x1160], [0x11a8], [0x1f3fb], [0x1f1e6], [0x200d, 0x1f468]].map((next) => [hex(next), next] as const))(
    'is joined by %s as in the library',
    async (_, next) => {
      expect(await compare((c) => [c, ...next])).toEqual([]);
      expect(await compare((c) => [0x1f468, c, ...next])).toEqual([]);
      expect(await compare((c) => [0x915, 0x94d, c, ...next])).toEqual([]);
    },
  );

  it('moves the cursor as in the host, at the start of a row and after a letter', { timeout: 120_000 }, async () => {
    const [host, window] = [hostScreen(40, 10), new XtermScreen(40, 10)];
    const printable = (c: number): boolean => c >= 0x20 && !(c >= 0x7f && c < 0xa0) && !(c >= 0xd800 && c < 0xe000);
    const wrong: string[] = [];
    for (let start = 0; start < CHARACTERS; start += 0x4000) {
      const characters = Array.from({ length: 0x4000 }, (_, i) => start + i).filter(printable);
      const output = characters.map((c) => `\r${String.fromCodePoint(c)}\x1b[6n\ra${String.fromCodePoint(c)}\x1b[6n`).join('');
      host.write(output);
      await window.write(output);
      const [actual, expected] = [window.replies(), await host.replies()].map((replies) => replies.split('R'));
      characters.forEach((c, i) => {
        const [first, second] = [2 * i, 2 * i + 1].map((at) => actual![at] === expected![at]);
        if (!(first && second) && wrong.length < 20) wrong.push(`${hex([c])}: ${actual!.slice(2 * i, 2 * i + 2)} instead of ${expected!.slice(2 * i, 2 * i + 2)}`);
      });
    }
    expect(wrong).toEqual([]);
  });
});

describe('sequences', () => {
  const SEQUENCES = {
    flags: ['🇺🇦', '🇯🇵🇫🇷', '🇺🇦🇫', '🏴󠁧󠁢󠁳󠁣󠁴󠁿', '🏳️‍🌈', '🏴‍☠️'],
    keycaps: ['1️⃣', '#️⃣*️⃣', '1⃣', '1️', '12️⃣'],
    'skin tones': ['👍🏽', '☝🏿', '🏽', 'a🏽', '👍🏽🏽', '👋🏻👋🏿'],
    families: ['👨‍👩‍👧‍👦', '👩🏽‍💻', '❤️‍🔥', '👩‍❤️‍💋‍👨', '👨‍', '👨‍x', '🧑🏿‍🤝‍🧑🏻'],
    'variation selectors': ['❤️', '❤', '✔️✔', '⌚\ufe0e', '⌚\ufe0ex', '⌚\ufe0e😀', '©️', '〰\ufe0e'],
    scripts: ['e\u0301n\u0303', 'é̂', 'क्षि', 'की', 'நி', '각각', '각', 'ᄀ', '日本語', 'שָׁ', 'กำ', '\u0600一', 'a\u302e'],
  };
  const COLS = 12;

  it.each(Object.entries(SEQUENCES))('%s are in the same cells at every column', { timeout: 120_000 }, async (_, sequences) => {
    for (const sequence of sequences) {
      // Whole, and with every character in a write of its own, after an escape sequence.
      for (const output of [sequence, [...sequence].join('\x1b[?25h')]) {
        for (let column = 0; column < COLS; column++) {
          const [host, window] = [hostScreen(COLS, 6), new XtermScreen(COLS, 6)];
          const text = `${'.'.repeat(column)}${output}|\r\n\x1b[41m${'.'.repeat(column)}${output}\x1b[6n`;
          host.write(text);
          await window.write(text);
          const when = JSON.stringify([column, output]);
          expect(window.replies(), when).toBe(await host.replies());
          const copy = new XtermScreen(COLS, 6);
          await copy.write(await host.window());
          expect(differences(window, copy), when).toEqual([]);
          host.end();
        }
      }
    }
  });

  it('stay whole when the window gets narrow and wide again', async () => {
    const text = Object.values(SEQUENCES).flat().join('.').repeat(3);
    const [host, window] = [hostScreen(40, 20), new XtermScreen(40, 20)];
    // The line of the cursor is cut, not wrapped again.
    host.write(`${text}\r\n`);
    await window.write(`${text}\r\n`);
    for (const cols of [33, 21, 28, 57]) {
      host.resize(cols, 20);
      window.terminal.resize(cols, 20);
      // One that U+FE0E made narrow after it had wrapped leaves the empty cell before it.
      expect(window.text().replaceAll(' ⌚\ufe0e', '⌚\ufe0e'), `${cols} columns`).toBe(text);
      expect(await host.text(), `${cols} columns`).toBe(text);
    }
  });

  it.each(['a\u200bb', '😀\ufe0fb', 'a\ufe0fb', '⌚\ufe0e\ufe0fb', '\ufeffab', '\u0301ab', '\x1b[4;41m\u200dab', 'a\u1160b', '语\u200e\u200fb', '\x1b[Ca\x1b[m\u200b\ufe0fb'])(
    'the host drops characters without a width that join nothing, the window only gives them no column: %j',
    async (output) => {
      const [host, window] = [hostScreen(COLS, 6), new XtermScreen(COLS, 6)];
      const text = `${output}\x1b[6n${'.'.repeat(COLS)}\r\n`.repeat(2);
      host.write(text);
      await window.write(text);
      expect(window.replies()).toBe(await host.replies());
      const copy = new XtermScreen(COLS, 6);
      await copy.write(await host.window());
      const dropped = /[\u200b-\u200f\ufe0f\u1160]/gu;
      expect(differences(window, copy).map((difference) => difference.replace(dropped, '')).filter((difference) => !/: (.*) instead of \1$/.test(difference))).toEqual([]);
    },
  );

  it('go on in the cell before the cursor when a window connects between their characters', async () => {
    for (const sequence of Object.values(SEQUENCES).flat()) {
      const characters = [...sequence];
      for (let cut = 1; cut < characters.length; cut++) {
        const [host, window, copy] = [hostScreen(COLS, 6), new XtermScreen(COLS, 6), new XtermScreen(COLS, 6)];
        const [before, after] = [characters.slice(0, cut).join(''), `${characters.slice(cut).join('')}|`];
        host.write(before);
        await window.write(before);
        await copy.write(await host.window());
        host.write(after);
        await Promise.all([window.write(after), copy.write(after)]);
        expect(differences(window, copy), JSON.stringify([before, after])).toEqual([]);
        host.end();
      }
    }
  });
});

describe('a cursor in the middle of a character', () => {
  /** Writes the output to both, expects the same cells and cursor and gives them back as rows of `[text, width]`. */
  async function cells(output: string, cols = 6, rows = 3): Promise<[string, number][][]> {
    const [host, window, copy] = [hostScreen(cols, rows), new XtermScreen(cols, rows), new XtermScreen(cols, rows)];
    host.write(output);
    await window.write(output);
    await copy.write(await host.window());
    expect(differences(window, copy), JSON.stringify(output)).toEqual([]);
    host.write('\x1b[6n');
    await window.write('\x1b[6n');
    expect(window.replies(), JSON.stringify(output)).toBe(await host.replies());
    const buffer = window.terminal.buffer.active;
    return Array.from({ length: rows }, (_, y) =>
      Array.from({ length: cols }, (_, x) => buffer.getLine(y)!.getCell(x)!)
        .map((cell): [string, number] => [cell.getChars(), cell.getWidth()])
        .filter(([text, width]) => text && width),
    );
  }

  it.each<[string, [string, number][]]>([
    // What joins the character does so and moves nothing; what does not is written over its half.
    ['日x\x1b[1;2H\u0301', [['日\u0301', 2], ['x', 1]]],
    ['日x\x1b[1;2H\u0301y', [['y', 1], ['x', 1]]],
    ['👨x\x1b[1;2H\u200d👩', [['👨\u200d👩', 2], ['x', 1]]],
    ['👨x\x1b[1;2H\u200d\x1b[m👩', [['👨\u200d👩', 2], ['x', 1]]],
    ['a⌚x\x1b[1;3H\ufe0e', [['a', 1], ['⌚\ufe0e', 1], ['x', 1]]],
    ['a⌚x\x1b[1;3H\ufe0eb', [['a', 1], ['⌚\ufe0e', 1], ['b', 1], ['x', 1]]],
    ['日x\x1b[1;2Hy', [['y', 1], ['x', 1]]],
    ['😀x\x1b[1;2H\x1b[K', []],
    // One that is wide only because of U+FE0F stays in its first column.
    ['⚠️x\x1b[1;2H:', [['⚠', 1], [':', 1], ['x', 1]]],
    ['⚠️\x1b[31m\x1b[1;2H\x1b[44m:', [['⚠', 1], [':', 1]]],
    ['1️⃣x\x1b[2G ', [['1⃣', 1], [' ', 1], ['x', 1]]],
    ['a❤️x\r\x1b[2C日', [['a', 1], ['❤', 1], ['日', 2]]],
    ['⚠️x\x1b[1;2H\u0301y', [['⚠\u0301', 1], ['y', 1], ['x', 1]]],
    ['\x1b[1;4m⚠️\x1b[0mx\x1b[4h\x1b[2G:\x1b[4l', [['⚠', 1], [':', 1], ['x', 1]]],
    ['\x1b(0⚠️\x1b[1;2Hq', [['⚠', 1], ['─', 1]]],
    ['⚠️x\x1b[1;2H\x1b[K', [['⚠', 1]]],
    ['⚠️x\x1b[1;2H\x1b[J', [['⚠', 1]]],
    ['⚠️x\x1b[1;2H\x1b[X', [['⚠', 1], ['x', 1]]],
    ['⚠️xy\x1b[1;2H\x1b[P', [['⚠', 1], ['x', 1], ['y', 1]]],
    ['⚠️x\x1b[1;2H\x1b[@', [['⚠', 1], ['x', 1]]],
    // Steps back over it lead to the emoji itself for a program that takes it for one column.
    ['⚠️x\b\by', [['y', 1], ['x', 1]]],
    ['⚠️x\x1b[2D\x1b[31my', [['y', 1], ['x', 1]]],
    ['⚠️\b\x1b[K', []],
    ['⚠️x\b\b\x1b[1;1H\x1b[1Cy', [['y', 1], ['x', 1]]],
  ])('is as in the host: %j', async (output, expected) => {
    expect((await cells(output))[0]).toEqual(expected);
  });

  it('keeps the look of an emoji that gets narrow', async () => {
    const window = new XtermScreen(6, 3);
    await window.write('\x1b[1;31;44m⚠️\x1b[0m\x1b[1;2H:');
    const cell = window.terminal.buffer.active.getLine(0)!.getCell(0)!;
    expect([cell.getChars(), cell.isBold() !== 0, cell.getFgColor(), cell.getBgColor()]).toEqual(['⚠', true, 1, 4]);
  });

  it.each<[string, [string, number][]]>([
    ['abcde🇺🇦', [['e', 1]]],
    ['abcde👍🏽', [['e', 1]]],
    ['abcde👨‍👩‍👧', [['e\u200d\u200d', 1]]],
    ['abcde1️⃣', [['e', 1], ['1⃣', 1]]],
    ['abcde1️⃣x', [['e', 1], ['x', 1]]],
    ['abcd🇺🇦🇯🇵', [['🇺🇦', 2]]],
    ['abcd❤️e\u0301', [['e\u0301', 1]]],
    ['abcdef\x1b[1;6H\u0301', [['e', 1], ['f\u0301', 1]]],
    ['abcdef\u0301日', [['e', 1], ['f\u0301', 1]]],
  ])('is as in the host at the edge without the wrap: %j', async (output, expected) => {
    const [row] = await cells(`\x1b[?7l${output}`);
    expect(row!.slice(row!.findIndex(([text]) => text === 'd') + 1 || 4)).toEqual(expected);
    // With the wrap back, all is as before.
    await cells(`\x1b[?7l${output}\x1b[?7h\r\n🇺🇦1️⃣.`);
  });

  // The file `VIM_FILE` as /usr/bin/vim 9.1 draws it.
  const VIM_FILE = '⚠️: note\n- **❤️Thanks**\n(ℹ️) info\n- ✔️ done\n| ✔️ | yes |\n⚠️ Do not run this twice\n';
  const VIM_OUTPUT =
    '\x1b[1;1H⚠️\x1b[1;2H: note\r\n- **❤️\x1b[2;6HThanks**\r\n(ℹ️\x1b[3;3H) info\r\n- ✔️\x1b[4;5Hdone\r\n| ✔️\x1b[5;5H| yes |\r\n⚠️\x1b[6;3HDo not run this twice';

  function expectVimFile(rows: string[]): void {
    for (const [y, line] of VIM_FILE.trimEnd().split('\n').entries()) {
      // vim steps over a space that is empty on the screen: the emoji's second half is there.
      const plain = (text: string): string => text.replace(/[\ufe0f ]/g, '');
      expect(plain(rows[y]!)).toBe(plain(line));
    }
  }

  it('shows the emoji of a file in vim', async () => {
    const rows = (await cells(VIM_OUTPUT, 40, 10)).map((row) => row.map(([text]) => text).join(''));
    expectVimFile(rows);
    expect(rows[0]).toBe('⚠: note');
  });

  const vim = '/usr/bin/vim';
  it.runIf(existsSync(vim))('shows them in the vim of this system', { timeout: 30_000 }, async () => {
    const folder = mkdtempSync(join(tmpdir(), 'mindal-vim-'));
    try {
      const file = join(folder, 'notes.md');
      writeFileSync(file, VIM_FILE);
      const env = { ...sanitizedEnv(), HOME: folder, TERM: 'xterm-256color', LANG: 'C.UTF-8', LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' };
      const args = ['-u', 'NONE', '-i', 'NONE', '-n', file];
      const { client: program } = await HostClient.connect(await startHost(folder, 's_vim', { program: vim, args, cols: 60, rows: 12, cwd: folder, env }));
      const window = new XtermScreen(60, 12);
      // The last line of the file, and then the line numbers in front of all of them.
      for (const [keys, sign] of [['', /this twice/], [':set nu\r', /6 (?:\x1b\[\d*m)*⚠[^]*this twice/]] as const) {
        const from = program.output().length;
        program.input(keys);
        await expect.poll(() => program.output().slice(from), { timeout: 10_000 }).toMatch(sign);
      }
      program.input(':q!\r');
      await program.next(FROM.EXIT);
      const output = program.output();
      program.send(TO.END);
      // Up to the end of the alternate screen.
      const shown = output.slice(0, output.lastIndexOf('\x1b[?1049l'));
      await window.write(shown);
      const host = hostScreen(60, 12);
      host.write(shown);
      const copy = new XtermScreen(60, 12);
      await copy.write(await host.window());
      expect(differences(window, copy)).toEqual([]);
      expectVimFile(window.text().split('\n').map((row) => row.replace(/^ +\d /, '')));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('neighbours that were written one by one', () => {
  it.each([
    '\x1b[1;3H🇺\x1b[1;1H🇯\x1b[1;5Hx',
    '\x1b[1;3H\x1b[31m👩\x1b[1;1H\x1b[44m👨\u200d\x1b[1;5Hx',
    '\x1b[1;5H🇫\x1b[1;3H🇺\x1b[1;1H🇯\x1b[2;1H.',
    // Around a wrap, and before one.
    '\x1b[2;1H🇺\x1b[1;9H🇯\x1b[3;1H.',
    'abcdefgh🇯x\x1b[1;7H🇺\x1b[1;5H🇯\x1b[3;1H.',
    '\x1b[1;9H🇺xy\x1b[1;7H🇯\x1b[3;1H.',
  ])('stay apart in a screen that is given back: %j', async (output) => {
    const [host, window, copy] = [hostScreen(10, 4), new XtermScreen(10, 4), new XtermScreen(10, 4)];
    host.write(`above\r\n\n\n\n\n${output}`);
    await window.write(`above\r\n\n\n\n\n${output}`);
    await copy.write(await host.window());
    expect(differences(window, copy).filter((difference) => !difference.includes('wrapped is'))).toEqual([]);
    const next = new XtermScreen(10, 4);
    await next.write(await host.history());
    expect(next.text()).toBe(window.text());
    // This holds for one character: what comes next joins as always.
    for (const screen of [window, copy]) await screen.write('\x1b[4;1H🇺\x1b[m🇦|');
    expect(differences(window, copy).filter((difference) => !difference.includes('wrapped is'))).toEqual([]);
  });
});

it('many characters in one cell take no time that grows with their square', async () => {
  for (const output of [`a${'\x1b[m\u0301'.repeat(40_000)}`, `日x${'\x1b[1;2H\u0301'.repeat(40_000)}`]) {
    const window = new XtermScreen(80, 24);
    const start = performance.now();
    await window.write(output);
    // Before: 5.5 s, now 10 ms.
    expect(performance.now() - start).toBeLessThan(1_500);
  }
});
