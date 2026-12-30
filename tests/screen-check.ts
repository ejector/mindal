// The host's screen (`host/src/bin/screen_check.rs`) beside an xterm.js, for tests that compare the
// two. `tests/integration/global-setup.ts` builds the program.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import * as headlessModule from '@xterm/headless';
import type { IBuffer, IBufferCell, Terminal as HeadlessTerminal } from '@xterm/headless';
import { useCharWidths } from '../src/core/char-width';
import { answerColorQueries } from '../src/core/terminal-queries';
import { ANSI_COLOR_KEYS, ansiColor, type TerminalTheme } from '../src/core/terminal-theme';
import { sanitizedEnv } from './test-env';

type HeadlessExports = typeof import('@xterm/headless');
const { Terminal } = ((headlessModule as { default?: HeadlessExports }).default ?? headlessModule) as HeadlessExports;

export const HISTORY = 10_000;
export const SCREEN_CHECK = join(import.meta.dirname, '..', 'host', 'target', process.platform === 'win32' ? 'screen-check.exe' : 'screen-check');

/** A screen of the host in a process of its own. */
export class HostScreen {
  private readonly child: ChildProcessWithoutNullStreams;
  private received = Buffer.alloc(0);
  private readonly waiting: { resolve: (answer: Buffer) => void; reject: (error: Error) => void }[] = [];
  private failure: Error | null = null;

  constructor(cols: number, rows: number, history = HISTORY) {
    this.child = spawn(SCREEN_CHECK, [cols, rows, history].map(String), { env: sanitizedEnv() });
    let errors = '';
    this.child.stderr.on('data', (data: Buffer) => (errors += data.toString()));
    this.child.stdout.on('data', (data: Buffer) => {
      this.received = Buffer.concat([this.received, data]);
      while (this.received.length >= 4 && this.received.length >= 4 + this.received.readUInt32LE()) {
        const end = 4 + this.received.readUInt32LE();
        this.waiting.shift()?.resolve(this.received.subarray(4, end));
        this.received = this.received.subarray(end);
      }
    });
    const fail = (error: Error): void => {
      this.failure = error;
      for (const waiter of this.waiting.splice(0)) waiter.reject(error);
    };
    this.child.stdin.on('error', fail);
    this.child.on('error', fail);
    this.child.on('close', (code) => fail(new Error(`screen-check ended (${code}): ${errors}`)));
  }

  private send(type: string, payload: Uint8Array = Buffer.alloc(0)): void {
    const head = Buffer.alloc(5);
    head.write(type);
    head.writeUInt32LE(payload.length, 1);
    this.child.stdin.write(Buffer.concat([head, payload]));
  }

  private ask(type: string, payload?: Uint8Array): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.send(type, payload);
    });
  }

  write(output: string | Uint8Array): void {
    this.send('W', typeof output === 'string' ? Buffer.from(output) : output);
  }

  resize(cols: number, rows: number): void {
    const size = Buffer.alloc(4);
    size.writeUInt16LE(cols);
    size.writeUInt16LE(rows, 2);
    this.send('Z', size);
  }

  setTheme(theme: TerminalTheme): void {
    const colors = [theme.foreground, theme.background, theme.cursor, ...ANSI_COLOR_KEYS.map((key) => ansiColor(theme, key))];
    this.send('C', Buffer.from(colors.map((color) => color.slice(1)).join(''), 'hex'));
  }

  /** What the window shows, as output for an empty terminal. */
  window(): Promise<Buffer> {
    return this.ask('S');
  }

  history(): Promise<Buffer> {
    return this.ask('H');
  }

  async text(): Promise<string> {
    return (await this.ask('T')).toString();
  }

  /** The replies to queries since the last call. */
  async replies(): Promise<string> {
    return (await this.ask('R')).toString();
  }

  /** For each sequence (each ends with 0xFFFFFFFF) how many of its characters share the first one's cell, and its width. */
  measure(sequences: Uint32Array): Promise<Buffer> {
    return this.ask('U', new Uint8Array(sequences.buffer));
  }

  end(): void {
    this.child.stdin.end();
  }
}

/** An xterm.js as the window has it, which answers queries as Mindal's core does. */
export class XtermScreen {
  readonly terminal: HeadlessTerminal;
  private answered = '';

  constructor(cols: number, rows: number, theme?: () => TerminalTheme) {
    this.terminal = new Terminal({ cols, rows, scrollback: HISTORY, allowProposedApi: true });
    useCharWidths(this.terminal);
    this.terminal.onData((data) => (this.answered += data));
    answerColorQueries(this.terminal.parser, (data) => (this.answered += data), theme);
  }

  write(output: string | Uint8Array): Promise<void> {
    return new Promise((resolve) => this.terminal.write(output, resolve));
  }

  replies(): string {
    const answered = this.answered;
    this.answered = '';
    return answered;
  }

  /** The lines as `HostedSession.readText` gives them. */
  text(): string {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y)!;
      const next = buffer.getLine(y + 1);
      const last = line.length - 1;
      // The last cell stays empty when the next character is too wide for it.
      const gap = next?.isWrapped && next.getCell(0)!.getWidth() === 2 && line.getCell(last)!.getChars() === '';
      const text = line.translateToString(false, 0, gap ? last : undefined);
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    return lines.map((line) => line.trimEnd()).join('\n').replace(/\n+$/, '');
  }
}

type ColorKind = 'Fg' | 'Bg';

// `31` and `38;5;1` are the same colour; xterm.js only stores them differently.
function color(cell: IBufferCell, kind: ColorKind): string {
  const value = kind === 'Fg' ? cell.getFgColor() : cell.getBgColor();
  if (kind === 'Fg' ? cell.isFgDefault() : cell.isBgDefault()) return 'default';
  return (kind === 'Fg' ? cell.isFgRGB() : cell.isBgRGB()) ? `#${value.toString(16)}` : String(value);
}

/** Everything seen of a cell: its characters, width, colours and style. */
function look(cell: IBufferCell): string {
  const text = cell.getChars() || ' ';
  const lines = [cell.isUnderline(), cell.isStrikethrough(), cell.isOverline()].map(Number).join('');
  const background = color(cell, 'Bg');
  // The foreground of an empty cell is seen only when it is inverted or lined.
  if (text === ' ' && !cell.isInverse() && lines === '000') return `" "${cell.getWidth()} on ${background}`;
  const style = [cell.isBold(), cell.isItalic(), cell.isDim(), cell.isBlink(), cell.isInverse(), cell.isInvisible()].map(Number).join('');
  return `"${text}"${cell.getWidth()} ${color(cell, 'Fg')} on ${background} ${style}${lines}`;
}

type Row = { wrapped: boolean; text: string; looks: string[] };

/** The rows of a buffer, and the place of the cursor's row in them. */
function rowsOf(buffer: IBuffer, cols: number, withoutColored: boolean): { rows: Row[]; cursor: number } {
  const rows: Row[] = [];
  let cursor = 0;
  for (let y = 0; y < buffer.length; y++) {
    if (y === buffer.baseY + buffer.cursorY) cursor = rows.length;
    const line = buffer.getLine(y)!;
    const looks = Array.from({ length: cols }, (_, x) => look(line.getCell(x)!));
    if (withoutColored && looks.every((cell) => cell.startsWith('" "1 on ')) && looks.some((cell) => !cell.endsWith('default'))) continue;
    rows.push({ wrapped: line.isWrapped, text: line.translateToString(true), looks });
  }
  return { rows, cursor };
}

function compareBuffers(shown: string, a: IBuffer, b: IBuffer, cols: number, withoutColored: boolean, differences: string[]): void {
  const name = a.type;
  const [expected, actual] = [rowsOf(a, cols, withoutColored), rowsOf(b, cols, withoutColored)];
  if (expected.rows.length !== actual.rows.length) differences.push(`${name}: ${actual.rows.length} rows instead of ${expected.rows.length}`);
  for (const [y, wanted] of expected.rows.slice(0, actual.rows.length).entries()) {
    const got = actual.rows[y]!;
    const at = `${name} row ${y}`;
    if (wanted.wrapped !== got.wrapped) differences.push(`${at}: wrapped is ${got.wrapped} "${wanted.text.slice(0, 30)}"`);
    const x = wanted.looks.findIndex((cell, x) => cell !== got.looks[x]);
    if (x >= 0) differences.push(`${at} column ${x}: ${got.looks[x]} instead of ${wanted.looks[x]}`);
  }
  const cursors = [`${b.cursorX},${actual.cursor}`, `${a.cursorX},${expected.cursor}`];
  if (a.type === shown && cursors[0] !== cursors[1]) differences.push(`${name}: cursor ${cursors.join(' instead of ')}`);
}

/**
 * What differs between two terminals: cells, wrapped rows, the cursor, modes and the screen shown.
 * `withoutColored` leaves out the rows that are empty but for a background.
 */
export function differences(expected: XtermScreen, actual: XtermScreen, withoutColored = false): string[] {
  const found: string[] = [];
  const [a, b] = [expected.terminal, actual.terminal];
  if (a.buffer.active.type !== b.buffer.active.type) found.push(`the ${b.buffer.active.type} screen is shown`);
  for (const type of a.buffer.active.type === 'alternate' ? (['normal', 'alternate'] as const) : (['normal'] as const)) {
    compareBuffers(a.buffer.active.type, a.buffer[type], b.buffer[type], a.cols, withoutColored, found);
  }
  for (const [mode, value] of Object.entries(a.modes)) {
    const got = b.modes[mode as keyof typeof b.modes];
    if (got !== value) found.push(`${mode} is ${got}`);
  }
  return found;
}
