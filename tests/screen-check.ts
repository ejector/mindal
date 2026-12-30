// The host's screen (`host/src/bin/screen_check.rs`) beside an xterm.js, for tests that compare the
// two. `tests/integration/global-setup.ts` builds the program.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import * as unicode11Module from '@xterm/addon-unicode11';
import * as headlessModule from '@xterm/headless';
import type { IBuffer, IBufferCell, Terminal as HeadlessTerminal } from '@xterm/headless';
import { answerColorQueries } from '../src/core/terminal-queries';
import { ANSI_COLOR_KEYS, ansiColor, type TerminalTheme } from '../src/core/terminal-theme';
import { sanitizedEnv } from './test-env';

type HeadlessExports = typeof import('@xterm/headless');
type UnicodeExports = typeof import('@xterm/addon-unicode11');
const { Terminal } = ((headlessModule as { default?: HeadlessExports }).default ?? headlessModule) as HeadlessExports;
const { Unicode11Addon } = ((unicode11Module as { default?: UnicodeExports }).default ?? unicode11Module) as UnicodeExports;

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

  private ask(type: string): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.send(type);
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
    this.terminal.loadAddon(new Unicode11Addon());
    this.terminal.unicode.activeVersion = '11';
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
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += line.translateToString(false);
      else lines.push(line.translateToString(false));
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

function compareBuffers(name: string, expected: IBuffer, actual: IBuffer, cols: number, differences: string[]): void {
  if (expected.length !== actual.length) differences.push(`${name}: ${actual.length} rows instead of ${expected.length}`);
  for (let y = 0; y < Math.min(expected.length, actual.length); y++) {
    const [a, b] = [expected.getLine(y)!, actual.getLine(y)!];
    const at = `${name} row ${y}`;
    if (a.isWrapped !== b.isWrapped) differences.push(`${at}: wrapped is ${b.isWrapped} "${a.translateToString(true).slice(0, 30)}"`);
    for (let x = 0; x < cols; x++) {
      const [wanted, got] = [look(a.getCell(x)!), look(b.getCell(x)!)];
      if (wanted === got) continue;
      differences.push(`${at} column ${x}: ${got} instead of ${wanted}`);
      break;
    }
  }
}

/** What differs between two terminals: cells, wrapped rows, the cursor, modes and the screen shown. */
export function differences(expected: XtermScreen, actual: XtermScreen): string[] {
  const found: string[] = [];
  const [a, b] = [expected.terminal, actual.terminal];
  compareBuffers('normal', a.buffer.normal, b.buffer.normal, a.cols, found);
  if (a.buffer.active.type !== b.buffer.active.type) found.push(`the ${b.buffer.active.type} screen is shown`);
  else if (a.buffer.active.type === 'alternate') compareBuffers('alternate', a.buffer.alternate, b.buffer.alternate, a.cols, found);
  const cursor = ({ cursorX, cursorY }: IBuffer): string => `cursor ${cursorX},${cursorY}`;
  if (cursor(a.buffer.active) !== cursor(b.buffer.active)) found.push(`${cursor(b.buffer.active)} instead of ${cursor(a.buffer.active)}`);
  for (const [mode, value] of Object.entries(a.modes)) {
    const got = b.modes[mode as keyof typeof b.modes];
    if (got !== value) found.push(`${mode} is ${got}`);
  }
  return found;
}
