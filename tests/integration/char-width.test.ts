// The widths of characters in Mindal's terminals beside those of libghostty-vt, the terminal in
// `mindal-host`: every character alone and next to others, and emoji sequences at every column.
import { afterEach, describe, expect, it } from 'vitest';
import { useCharWidths } from '../../src/core/char-width';
import { differences, HostScreen, XtermScreen } from '../screen-check';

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
      // A row whose last column was too narrow for the next character ends with an empty cell.
      expect(window.text().replaceAll(' ', ''), `${cols} columns`).toBe(text);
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
