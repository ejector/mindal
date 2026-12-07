// Terminal query replies: main's headless terminal answers each query once (colours included),
// and a terminal with `swallowQueries` (the window's xterm.js) answers none; the colours a program
// set, as sequences for the window's snapshot.
import * as headlessModule from '@xterm/headless';
import { describe, expect, it } from 'vitest';
import { answerColorQueries, parseColorSpec, rgbReply, swallowQueries, TERMINAL_THEME } from '../../src/core/terminal-queries';

type HeadlessExports = typeof import('@xterm/headless');
const { Terminal } = ((headlessModule as { default?: HeadlessExports }).default ?? headlessModule) as HeadlessExports;

/** The queries xterm.js answers on its own (the headless terminal too). */
const CSI_DCS_QUERIES = [
  '\x1b[c', // DA1
  '\x1b[>c', // DA2
  '\x1b[5n', // DSR status
  '\x1b[6n', // CPR
  '\x1b[?6n', // DEC CPR
  '\x1b[4$p', // DECRQM, ANSI mode
  '\x1b[?25$p', // DECRQM, DEC mode
  '\x1bP$qr\x1b\\', // DECRQSS
];

const QUERIES = [
  ...CSI_DCS_QUERIES,
  '\x1b]10;?\x07',
  '\x1b]11;?\x1b\\',
  '\x1b]12;?\x07',
  '\x1b]4;1;?\x07',
];

function terminal(): { term: InstanceType<typeof Terminal>; replies: string[]; write(data: string): Promise<void> } {
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const replies: string[] = [];
  term.onData((data) => replies.push(data));
  return { term, replies, write: (data) => new Promise((resolve) => term.write(data, resolve)) };
}

describe('terminal queries', () => {
  it("main's terminal answers every query exactly once", async () => {
    const t = terminal();
    answerColorQueries(t.term.parser, (data) => t.replies.push(data));
    for (const query of QUERIES) await t.write(query);
    expect(t.replies).toEqual([
      '\x1b[?1;2c',
      '\x1b[>0;276;0c',
      '\x1b[0n',
      '\x1b[1;1R',
      '\x1b[?1;1R',
      '\x1b[4;2$y',
      '\x1b[?25;1$y',
      '\x1bP1$r1;24r\x1b\\',
      '\x1b]10;rgb:cccc/cccc/cccc\x1b\\',
      '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\',
      '\x1b]12;rgb:cccc/cccc/cccc\x1b\\',
      '\x1b]4;1;rgb:cccc/0000/0000\x1b\\',
    ]);
  });

  it('reports colours the program set, and the theme again once restored', async () => {
    const t = terminal();
    answerColorQueries(t.term.parser, (data) => t.replies.push(data));
    await t.write('\x1b]11;#102030\x07\x1b]11;?\x07\x1b]10;rgb:ff/80/00;?\x07\x1b]4;200;#abc;200;?\x07');
    expect(t.replies).toEqual([
      '\x1b]11;rgb:1010/2020/3030\x1b\\',
      '\x1b]11;rgb:1010/2020/3030\x1b\\',
      '\x1b]4;200;rgb:a0a0/b0b0/c0c0\x1b\\',
    ]);
    t.replies.length = 0;
    await t.write('\x1b]111\x07\x1b]104\x07\x1b]11;?\x07\x1b]4;200;?\x07\x1b]4;16;?\x07\x1b]4;255;?\x07');
    expect(t.replies).toEqual([
      '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\',
      '\x1b]4;200;rgb:ffff/0000/d7d7\x1b\\',
      '\x1b]4;16;rgb:0000/0000/0000\x1b\\',
      '\x1b]4;255;rgb:eeee/eeee/eeee\x1b\\',
    ]);
  });

  // The headless terminal never answers colour queries itself, so the OSC side of `swallowQueries`
  // is checked on its handlers (the next test).
  it("the window's terminal answers no CSI or DCS query", async () => {
    const t = terminal();
    swallowQueries(t.term.parser);
    for (const query of CSI_DCS_QUERIES) await t.write(query);
    expect(t.replies).toEqual([]);
  });

  it('passes colour sets without a query on to the terminal', () => {
    const osc = new Map<number, (data: string) => boolean>();
    swallowQueries({
      registerCsiHandler: () => undefined,
      registerDcsHandler: () => undefined,
      registerOscHandler: (ident, callback) => osc.set(ident, callback),
    });
    expect(osc.get(11)!('#000000')).toBe(false);
    expect(osc.get(11)!('?')).toBe(true);
    expect(osc.get(10)!('#000000;?')).toBe(true);
    expect(osc.get(12)!('#000000;?')).toBe(false); // OSC 12 has no slot after it
    expect(osc.get(4)!('1;#000000')).toBe(false);
    expect(osc.get(4)!('1;#000000;2;?')).toBe(true);
  });

  it('gives the window the colours the program set: restores first, then the changed colours', async () => {
    const t = terminal();
    const colors = answerColorQueries(t.term.parser, () => {});
    const restores = '\x1b]104\x1b\\\x1b]110\x1b\\\x1b]111\x1b\\\x1b]112\x1b\\';
    expect(colors.windowSequences()).toBe(restores);
    await t.write('\x1b]11;#102030\x07\x1b]4;1;#abc;200;rgb:ff/00/d7\x07\x1b]12;#fff\x07');
    // 200 is set to its default colour: not repeated.
    expect(colors.windowSequences()).toBe(
      restores + '\x1b]4;1;rgb:a0a0/b0b0/c0c0\x1b\\' + '\x1b]11;rgb:1010/2020/3030\x1b\\' + '\x1b]12;rgb:f0f0/f0f0/f0f0\x1b\\',
    );
    await t.write('\x1b]104\x07\x1b]111\x07');
    expect(colors.windowSequences()).toBe(restores + '\x1b]12;rgb:f0f0/f0f0/f0f0\x1b\\');
  });

  it('parses colour specs like xterm.js and reports them in 16 bits', () => {
    expect(parseColorSpec('#fff')).toEqual([240, 240, 240]);
    expect(parseColorSpec('#1E1E1E')).toEqual([30, 30, 30]);
    expect(parseColorSpec('#123456789')).toEqual([0x12, 0x45, 0x78]);
    expect(parseColorSpec('#ffff00000000')).toEqual([255, 0, 0]);
    expect(parseColorSpec('rgb:f/8/0')).toEqual([255, 136, 0]);
    expect(parseColorSpec('rgb:ffff/0000/8080')).toEqual([255, 0, 128]);
    expect(parseColorSpec('rgb:ff/0/00')).toBeUndefined();
    expect(parseColorSpec('red')).toBeUndefined();
    expect(parseColorSpec('#12345')).toBeUndefined();
    expect(rgbReply([0x1e, 0, 0xff])).toBe('rgb:1e1e/0000/ffff');
    expect(TERMINAL_THEME.background).toBe('#1e1e1e');
  });
});
