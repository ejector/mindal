import { describe, expect, it } from 'vitest';
import { TextFile, type FileInfo, type TextChange, type TextEncodingName, type TextFileOptions } from '../../src/viewer-page/text-file';

/** A file as main serves it, with what the page asked for. */
class FakeFile {
  bytes: Buffer | null;
  ino = '1';
  mtimeMs = 1;
  encoding: TextEncodingName = 'utf-8';
  closed = false;
  asked: string[] = [];
  /** While set, every answer waits for it. */
  gate: Promise<void> | null = null;

  constructor(content: string | Buffer) {
    this.bytes = Buffer.from(content);
  }

  write(content: string | Buffer | null): void {
    this.bytes = content === null ? null : Buffer.from(content);
    this.mtimeMs++;
  }

  append(content: string | Buffer): void {
    this.write(Buffer.concat([this.bytes!, Buffer.from(content)]));
  }

  private breaks(to: number): number[] {
    const unit = this.encoding === 'utf-8' ? 1 : 2;
    const low = this.encoding === 'utf-16be' ? 1 : 0;
    const found: number[] = [];
    for (let at = 0; at + unit <= to; at += unit) if (this.bytes![at + low] === 10 && (unit === 1 || this.bytes![at + 1 - low] === 0)) found.push(at + unit);
    return found;
  }

  requests: TextFileOptions['requests'] = {
    info: async () => {
      this.asked.push('info');
      await this.gate;
      if (this.closed) return 'closed';
      return this.bytes && ({ size: this.bytes.length, mtimeMs: this.mtimeMs, ino: this.ino, encoding: this.encoding } satisfies FileInfo);
    },
    bytes: async (from, to) => {
      this.asked.push(`${from}-${to}`);
      await this.gate;
      return this.bytes && new Uint8Array(this.bytes.subarray(from, to));
    },
    lineAt: async (byte) => {
      this.asked.push(`lineAt ${byte}`);
      await this.gate;
      return this.breaks(byte).length;
    },
    offsetOf: async (line) => {
      this.asked.push(`offsetOf ${line}`);
      const starts = [0, ...this.breaks(this.bytes!.length)].filter((at) => at < this.bytes!.length);
      const last = Math.min(line, starts.length);
      return { line: last, offset: starts[last - 1]! };
    },
  };
}

interface Opened {
  file: TextFile;
  changes: TextChange[];
  /** The held rows as `number:text`. */
  shown(): string[];
}

async function open(fake: FakeFile, options: Partial<TextFileOptions> = {}): Promise<Opened> {
  const changes: TextChange[] = [];
  const file = new TextFile({ requests: fake.requests, log: false, line: null, changed: (change) => changes.push(change), ...options });
  await file.poll();
  await settled();
  return {
    file,
    changes,
    shown: () => Array.from({ length: file.rows.length }, (_, row) => `${file.numberOf(file.rows.lineOf(row))}:${file.rows.text(row)}`),
  };
}

/** Lets the answers that nothing waits for (`lineAt`) come. */
function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

function lines(from: number, to: number): string {
  return Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join('');
}

function numbered(from: number, to: number): string[] {
  return Array.from({ length: to - from + 1 }, (_, i) => `${from + i}:line ${from + i}`);
}

const LOG = { log: true };

describe('the held part', () => {
  it('is the whole file up to the limits', async () => {
    const text = lines(1, 9);
    const { file, shown, changes } = await open(new FakeFile(text), { maxBytes: text.length, maxLines: 9 });
    expect(shown()).toEqual(numbered(1, 9));
    expect([file.holdsStart, file.holdsEnd, file.following]).toEqual([true, true, false]);
    expect(changes).toEqual([{ kind: 'replaced', shift: 0 }]);
  });

  it('is empty for an empty file, which may grow', async () => {
    const fake = new FakeFile('');
    const { file, shown } = await open(fake);
    expect([shown(), file.holdsStart, file.holdsEnd]).toEqual([[], true, true]);
    fake.append('a\n');
    await file.poll();
    expect(shown()).toEqual(['1:a']);
  });

  it('is the first part of a larger file, whole lines', async () => {
    const byBytes = await open(new FakeFile(lines(1, 9)), { maxBytes: 24, pieceBytes: 10 });
    expect(byBytes.shown()).toEqual(numbered(1, 3));
    expect([byBytes.file.holdsStart, byBytes.file.holdsEnd]).toEqual([true, false]);
    const byLines = await open(new FakeFile(lines(1, 9)), { maxLines: 4 });
    expect(byLines.shown()).toEqual(numbered(1, 4));
    expect(byLines.file.holdsEnd).toBe(false);
  });

  it('ends at the last whole line when the line at the limit is longer than a piece', async () => {
    const { file, shown } = await open(new FakeFile(`${lines(1, 5)}${'x'.repeat(90)}\n`), { maxBytes: 60, pieceBytes: 20 });
    expect(shown()).toEqual(numbered(1, 5));
    expect([file.rows.byteLength, file.holdsEnd]).toEqual([35, false]);
  });

  it("is a log's last part, its numbers known once counted", async () => {
    const fake = new FakeFile(lines(1, 9));
    const { file, shown, changes } = await open(fake, { ...LOG, maxBytes: 24, pieceBytes: 10 });
    expect(shown()).toEqual(numbered(7, 9));
    expect([file.holdsStart, file.holdsEnd, file.following]).toEqual([false, true, true]);
    expect(fake.asked).toContain(`lineAt ${9 * 7 - 24}`);
    expect(changes).toEqual([{ kind: 'replaced', shift: null }, { kind: 'state' }]);
    const byLines = await open(new FakeFile(lines(1, 9)), { ...LOG, maxLines: 4 });
    expect(byLines.shown()).toEqual(numbered(6, 9));
    expect(byLines.file.holdsStart).toBe(false);
  });

  it('is the part around a line', async () => {
    const fake = new FakeFile(lines(100, 199));
    const { file, shown } = await open(fake, { line: 50, maxBytes: 90 });
    expect(shown()).toEqual(Array.from({ length: 9 }, (_, i) => `${46 + i}:line ${145 + i}`));
    expect(file.findLine(50)).toEqual({ line: file.rows.lineOf(4), exact: true });
    expect([file.findLine(45), file.findLine(60), file.holdsStart, file.holdsEnd]).toEqual([null, null, false, false]);
    expect(fake.asked.some((asked) => asked.startsWith('lineAt'))).toBe(false);
  });

  it('is read again when the file is rewritten between finding the line and reading around it', async () => {
    for (const rewritten of [`a\nb\nc\n${lines(1, 99)}`, lines(4, 99), lines(1, 99).replace('line 1\n', 'line\n1\n')]) {
      const fake = new FakeFile(lines(1, 99));
      const { offsetOf } = fake.requests;
      fake.requests.offsetOf = async (line) => {
        const found = await offsetOf(line);
        fake.requests.offsetOf = offsetOf;
        fake.write(rewritten);
        return found;
      };
      const { file, shown } = await open(fake, { line: 50, maxBytes: 200 });
      await file.poll();
      const all = rewritten.split('\n');
      expect(shown().length).toBeGreaterThan(10);
      expect(shown()).toEqual(shown().map((row) => `${parseInt(row)}:${all[parseInt(row) - 1]}`));
      expect(file.findLine(50)?.exact).toBe(true);
    }
  });

  it('is the part around a line, also past the end, of a log that grows with every request', async () => {
    for (const [line, more] of [[50, 1], [50, 5], [5000, 1], [5000, 2], [5000, 5]] as const) {
      const fake = new FakeFile(lines(1, 99));
      const { bytes, offsetOf } = fake.requests;
      let next = 100;
      const grow = (): void => {
        fake.append(lines(next, next + more - 1));
        next += more;
      };
      fake.requests.bytes = (from, to) => (grow(), bytes(from, to));
      fake.requests.offsetOf = (asked) => (grow(), offsetOf(asked));
      const { file, shown } = await open(fake, { ...LOG, line, maxBytes: 200 });
      expect(file.findLine(line)?.exact).toBe(line === 50);
      const first = parseInt(shown()[0]!);
      expect(shown().length).toBeGreaterThan(10);
      expect(shown()).toEqual(numbered(first, first + shown().length - 1));
    }
  });

  it('is the part around a line of a small file with too many lines', async () => {
    const { file, shown } = await open(new FakeFile(lines(1, 99)), { line: 50, maxLines: 10 });
    expect(shown()).toEqual(numbered(45, 54));
    expect(file.holdsEnd).toBe(false);
  });

  it('keeps the asked line, cut, when it alone is longer than the rest of the part', async () => {
    const { file, shown } = await open(new FakeFile(`${lines(1, 9)}${'x'.repeat(200)}\n${lines(11, 19)}`), { line: 10, maxBytes: 60, pieceBytes: 20 });
    expect(shown()).toEqual([...numbered(6, 9), `10:${'x'.repeat(30)}`]);
    expect(file.findLine(10)?.exact).toBe(true);
  });

  it('is the start for a line near it, and the end for one near the end or past it', async () => {
    const start = await open(new FakeFile(lines(100, 199)), { line: 2, maxBytes: 90 });
    expect(start.shown()[0]).toBe('1:line 100');
    expect(start.file.holdsStart).toBe(true);
    for (const line of [99, 5000]) {
      const { file, shown } = await open(new FakeFile(lines(100, 199)), { line, maxBytes: 90 });
      expect(shown().at(-1)).toBe('100:line 199');
      expect(shown()).toHaveLength(9);
      expect(file.holdsEnd).toBe(true);
      expect(file.findLine(line)).toEqual({ line: file.rows.nextLine - (line === 99 ? 2 : 1), exact: line === 99 });
    }
  });

  it('is a part of one giant line, read from its start or its end', async () => {
    const giant = 'x'.repeat(50_000);
    const start = await open(new FakeFile(giant), { maxBytes: 10_000, pieceBytes: 3000 });
    expect(start.file.rows.all()).toBe('x'.repeat(10_000));
    expect(start.file.numberOf(0)).toBe(1);
    const end = await open(new FakeFile(`a\n${giant}y`), { ...LOG, maxBytes: 10_000, pieceBytes: 3000 });
    expect(end.file.rows.all()).toBe(`${'x'.repeat(9999)}y`);
    expect(end.file.numberOf(end.file.rows.firstLine)).toBe(2);
  });

  it('starts paused when a log is opened at a line, and counts what comes', async () => {
    const fake = new FakeFile(lines(1, 9));
    const { file } = await open(fake, { ...LOG, line: 3 });
    expect([file.following, file.newLines]).toEqual([false, 0]);
    fake.append(lines(10, 11));
    await file.poll();
    expect(file.newLines).toBe(2);
  });
});

describe('a change of the file', () => {
  /** Files checked whole and files checked by their last bytes. */
  const sizes = [
    ['a small file', ''],
    ['a large file', 'x'.repeat(1024 * 1024)],
  ] as const;

  it.each(sizes)('adds appended bytes to %s', async (_, first) => {
    const fake = new FakeFile(`${first}\nab`);
    const { file, changes } = await open(fake);
    const { rows } = file;
    changes.length = 0;
    fake.append('c\nd\n');
    await file.poll();
    expect(file.rows).toBe(rows);
    expect(rows.slice({ line: 1, column: 0 }, { line: 9, column: 0 })).toBe('abc\nd\n');
    expect(changes).toEqual([{ kind: 'grown', dropped: 0 }, { kind: 'state' }]);
  });

  it.each(sizes)('reads %s again when it is rewritten, longer, as long or shorter', async (_, first) => {
    const fake = new FakeFile(`${first}\nabc`);
    const { file, changes } = await open(fake);
    for (const text of ['xbc\nd', 'xyz\nd', 'x', '']) {
      changes.length = 0;
      fake.write(`${first}\n${text}`);
      await file.poll();
      expect(changes).toEqual([{ kind: 'replaced', shift: 0 }]);
      expect(file.rows.slice({ line: 1, column: 0 }, { line: 9, column: 0 })).toBe(text);
    }
    fake.write('');
    await file.poll();
    expect(file.rows.length).toBe(0);
  });

  it('sees a rewritten start of a small file whose end stayed', async () => {
    const tail = 'x'.repeat(10_000);
    const fake = new FakeFile(`a\n${tail}`);
    const { file } = await open(fake);
    fake.write(`b\n${tail}more`);
    await file.poll();
    expect(file.rows.text(0)).toBe('b');
  });

  it('reads another file under the name again', async () => {
    const fake = new FakeFile('abc\n');
    const { file, changes } = await open(fake);
    fake.ino = '2';
    fake.write('abc\nd\n');
    await file.poll();
    expect(changes.at(-1)).toEqual({ kind: 'replaced', shift: 0 });
    expect(file.rows.all()).toBe('abc\nd\n');
  });

  it('leaves the text alone when the file was only touched, and asks nothing more when it was not', async () => {
    const fake = new FakeFile('abc\n');
    const { file, changes } = await open(fake);
    const { rows } = file;
    fake.write('abc\n');
    await file.poll();
    expect(file.rows).toBe(rows);
    fake.asked = [];
    changes.length = 0;
    await file.poll();
    expect([fake.asked, changes]).toEqual([['info'], []]);
  });

  it('keeps the text of a deleted file until it is back', async () => {
    const fake = new FakeFile('abc\n');
    const { file, changes } = await open(fake);
    changes.length = 0;
    fake.write(null);
    await file.poll();
    await file.poll();
    expect([file.missing, file.rows.all(), changes]).toEqual([true, 'abc\n', [{ kind: 'state' }]]);
    fake.ino = '2';
    fake.write('new\n');
    await file.poll();
    expect([file.missing, file.rows.all()]).toEqual([false, 'new\n']);
  });

  it('opens a missing file once it is there', async () => {
    const fake = new FakeFile('');
    fake.write(null);
    const { file } = await open(fake);
    expect([file.missing, file.rows.length]).toEqual([true, 0]);
    fake.write('a');
    await file.poll();
    expect([file.missing, file.rows.all()]).toEqual([false, 'a']);
  });

  it('keeps the text when the file gets shorter under the reading, and reads it again', async () => {
    const fake = new FakeFile('abc\n');
    const { file } = await open(fake);
    const { bytes } = fake.requests;
    let short = true;
    fake.requests.bytes = async (from, to) => bytes(from, short ? to - 1 : to);
    fake.ino = '2';
    fake.write('xyz\n');
    await file.poll();
    expect(file.rows.all()).toBe('abc\n');
    short = false;
    await file.poll();
    expect(file.rows.all()).toBe('xyz\n');
  });

  it('goes on after a request that failed', async () => {
    const fake = new FakeFile('abc\n');
    const { info } = fake.requests;
    fake.requests.info = () => Promise.reject(new Error('no answer'));
    const { file } = await open(fake);
    fake.requests.info = info;
    await file.poll();
    expect(file.rows.all()).toBe('abc\n');
  });

  it('keeps the wrap width in the new rows', async () => {
    const fake = new FakeFile('abcdef');
    const { file } = await open(fake);
    file.rows.setWrap(4);
    fake.write('ghijkl');
    await file.poll();
    expect([file.rows.wrap, file.rows.text(0)]).toEqual([4, 'ghij']);
  });

  it('stops for good when the viewer is closed', async () => {
    const fake = new FakeFile('abc\n');
    const { file } = await open(fake);
    fake.closed = true;
    await file.poll();
    expect(file.closed).toBe(true);
    fake.asked = [];
    await file.poll();
    await file.goToEnd();
    expect(fake.asked).toEqual([]);
  });

  it('asks nothing while an answer is under way', async () => {
    const fake = new FakeFile('abc\n');
    const { file } = await open(fake);
    let answer = (): void => undefined;
    fake.gate = new Promise((resolve) => (answer = resolve));
    fake.asked = [];
    fake.append('d\n');
    const first = file.poll();
    await Promise.all([file.poll(), file.poll(), file.poll()]);
    expect(fake.asked).toEqual(['info']);
    answer();
    await first;
    expect(file.rows.all()).toBe('abc\nd\n');
  });
});

describe('following', () => {
  it('drops the oldest lines past the limits and keeps the numbers', async () => {
    const fake = new FakeFile(lines(1, 9));
    const { file, shown, changes } = await open(fake, { ...LOG, maxLines: 9, pieceBytes: 16 });
    changes.length = 0;
    fake.append(lines(10, 12));
    await file.poll();
    expect(shown()).toEqual(numbered(4, 12));
    expect(changes.filter((change) => change.kind === 'grown').reduce((sum, change) => sum + change.dropped, 0)).toBe(3);
    expect(file.holdsEnd).toBe(true);
  });

  it('reads the last part again when more came than it holds', async () => {
    const fake = new FakeFile(lines(1, 3));
    const { file, shown, changes } = await open(fake, { ...LOG, maxBytes: 30 });
    fake.append(lines(4, 99));
    await file.poll();
    await settled();
    expect(shown()).toEqual(numbered(97, 99));
    expect([changes.at(-2), file.following]).toEqual([{ kind: 'replaced', shift: null }, true]);
  });

  it('pauses, counts the new lines and follows again from the end', async () => {
    const fake = new FakeFile(lines(1, 3));
    const { file, changes } = await open(fake, LOG);
    file.pause();
    file.pause();
    expect([file.following, file.newLines, changes.at(-1)]).toEqual([false, 0, { kind: 'state' }]);
    fake.append(lines(4, 6));
    await file.poll();
    expect([file.newLines, file.rows.lineCount, file.pausedAtLimit]).toEqual([3, 6, false]);
    await file.reachedEnd();
    expect([file.following, file.newLines]).toEqual([true, 0]);
  });

  it('drops nothing while paused', async () => {
    const fake = new FakeFile(lines(1, 8));
    const { file, shown } = await open(fake, { ...LOG, maxLines: 9, pieceBytes: 16 });
    file.pause();
    fake.append(lines(9, 12));
    await file.poll();
    expect(shown()).toEqual(numbered(1, 9));
    expect([file.pausedAtLimit, file.holdsEnd]).toEqual([true, false]);
  });

  it('ends at a whole line when the byte limit is reached while paused', async () => {
    const fake = new FakeFile(lines(1, 9));
    const { file, shown } = await open(fake, { ...LOG, maxBytes: 26 });
    file.pause();
    fake.append(lines(10, 12));
    await file.poll();
    expect(shown()).toEqual(numbered(7, 9));
    expect([file.pausedAtLimit, file.holdsEnd, file.newLines]).toEqual([true, false, 0]);
    fake.append(lines(13, 13));
    await file.poll();
    expect(shown()).toEqual(numbered(7, 9));
    await file.reachedEnd();
    expect(shown()).toEqual(numbered(11, 13));
  });

  it('takes the start of a line back when its rest does not fit', async () => {
    for (const pieceBytes of [4, 100]) {
      const fake = new FakeFile(`${lines(1, 3)}li`);
      const { file, shown, changes } = await open(fake, { ...LOG, maxBytes: 30, pieceBytes });
      file.pause();
      expect(shown()).toEqual([...numbered(1, 3), '4:li']);
      changes.length = 0;
      fake.append(`ne 4 ${'x'.repeat(50)}\n`);
      await file.poll();
      expect(shown()).toEqual(numbered(1, 3));
      expect(changes.at(-2)).toEqual({ kind: 'grown', dropped: 0 });
      expect(file.pausedAtLimit).toBe(true);
      // What was taken back is forgotten: the file cut there and grown again goes on after line 3.
      fake.write(lines(1, 3));
      await file.poll();
      expect([file.pausedAtLimit, file.holdsEnd]).toEqual([false, true]);
      fake.append(lines(4, 4));
      await file.poll();
      expect(shown()).toEqual(numbered(1, 4));
    }
  });

  it('knows a rewritten large file after a line was taken back', async () => {
    const first = `${'x'.repeat(1024 * 1024)}\n${lines(2, 2)}`;
    const fake = new FakeFile(first);
    const { file, changes } = await open(fake, { ...LOG, maxBytes: first.length + 20 });
    file.pause();
    fake.append('y'.repeat(5000));
    await file.poll();
    expect([file.rows.byteLength, file.pausedAtLimit]).toEqual([first.length, true]);
    changes.length = 0;
    fake.write(`${first.slice(0, -2)}!\n${'y'.repeat(6000)}`);
    await file.poll();
    expect(changes).toContainEqual({ kind: 'replaced', shift: null });
  });

  it('reads no more once paused at the limit, and the end again when the end is reached', async () => {
    const fake = new FakeFile(lines(1, 9));
    const { file, shown } = await open(fake, { ...LOG, maxLines: 9 });
    file.pause();
    const held = file.rows.byteLength;
    for (const [from, to] of [[10, 12], [13, 20]] as const) {
      fake.append(lines(from, to));
      fake.asked = [];
      await file.poll();
      expect(fake.asked.filter((asked) => !asked.endsWith(`-${held}`))).toEqual(['info']);
      expect([file.pausedAtLimit, file.holdsEnd]).toEqual([true, false]);
    }
    expect(shown()).toEqual(numbered(1, 9));
    await file.reachedEnd();
    expect(shown()).toEqual(numbered(12, 20));
    expect([file.following, file.pausedAtLimit, file.holdsEnd]).toEqual([true, false, true]);
  });

  it('does not start at the end of a part that is not the end of the file, but from "Go to end"', async () => {
    for (const line of [null, 5]) {
      const fake = new FakeFile(lines(1, 99));
      const { file, shown } = await open(fake, { line, maxLines: 9 });
      const before = shown();
      await file.reachedEnd();
      fake.append(lines(100, 101));
      await file.poll();
      await file.reachedEnd();
      expect(shown()).toEqual(before);
      expect([file.following, file.pausedAtLimit, file.holdsEnd]).toEqual([false, false, false]);
      await file.goToEnd();
      expect(shown()).toEqual(numbered(93, 101));
      expect([file.following, file.holdsEnd]).toEqual([true, true]);
      fake.append(lines(102, 102));
      await file.poll();
      expect(shown()).toEqual(numbered(94, 102));
    }
  });

  it('tells how far a line moved in another part, when its number or the same first byte tells', async () => {
    const fake = new FakeFile(lines(1, 99));
    const { file, changes } = await open(fake, { line: 50, maxBytes: 90 });
    const replaced = (): TextChange | undefined => changes.filter((change) => change.kind === 'replaced').at(-1);
    // The last part's numbers are only counted afterwards.
    await file.goToEnd();
    expect(replaced()).toEqual({ kind: 'replaced', shift: null });
    // Of the same size, written anew: the part begins at the same byte.
    file.pause();
    fake.write(lines(1, 99).replace('line 98', 'LINE 98'));
    await file.poll();
    expect(replaced()).toEqual({ kind: 'replaced', shift: 0 });
    await settled();
    const first = file.numberOf(0)!;
    expect(first).toBeGreaterThan(80);
    fake.write(lines(1, 3));
    await file.poll();
    expect(replaced()).toEqual({ kind: 'replaced', shift: first - 1 });
  });

  it('follows any file from its end once the user is there', async () => {
    const fake = new FakeFile(lines(1, 9));
    const { file, shown } = await open(fake, { maxLines: 9 });
    await file.reachedEnd();
    fake.append(lines(10, 10));
    await file.poll();
    expect(shown()).toEqual(numbered(2, 10));
  });

  it('goes to the end after the requests under way, unless the user went up meanwhile', async () => {
    const fake = new FakeFile(lines(1, 99));
    const { file, shown } = await open(fake, { maxLines: 9 });
    let answer = (): void => undefined;
    fake.gate = new Promise((resolve) => (answer = resolve));
    const poll = file.poll();
    const end = file.goToEnd();
    expect(file.following).toBe(true);
    file.pause();
    answer();
    await Promise.all([poll, end]);
    expect([shown(), file.following]).toEqual([numbered(1, 9), false]);
  });

  it('keeps the held text when the user goes up while the end is read', async () => {
    for (const request of ['info', 'bytes'] as const) {
      const fake = new FakeFile(lines(1, 99));
      const { file, shown, changes } = await open(fake, { maxLines: 9 });
      const { info, bytes } = fake.requests;
      fake.requests.info = () => (request === 'info' && file.pause(), info());
      fake.requests.bytes = (from, to) => (request === 'bytes' && file.pause(), bytes(from, to));
      changes.length = 0;
      await file.goToEnd();
      expect([shown(), file.following]).toEqual([numbered(1, 9), false]);
      Object.assign(fake.requests, { info, bytes });
      await file.poll();
      expect(changes.map((change) => change.kind)).not.toContain('replaced');
      // The part held is still the first one, also of another file under the name.
      fake.ino = '2';
      fake.write(lines(1, 50));
      await file.poll();
      expect(changes).toContainEqual({ kind: 'replaced', shift: 0 });
      expect(shown()).toEqual(numbered(1, 9));
      await file.goToEnd();
      expect(shown()).toEqual(numbered(42, 50));
    }
  });

  it('stays paused at the limit when the user goes up again while the end is read', async () => {
    const fake = new FakeFile(lines(1, 9));
    const { file, shown } = await open(fake, { ...LOG, maxLines: 9 });
    file.pause();
    fake.append(lines(10, 20));
    await file.poll();
    const { bytes } = fake.requests;
    fake.requests.bytes = (from, to) => (file.pause(), bytes(from, to));
    await file.goToEnd();
    fake.requests.bytes = bytes;
    await file.poll();
    expect([shown(), file.following, file.pausedAtLimit]).toEqual([numbered(1, 9), false, true]);
    await file.reachedEnd();
    expect([shown(), file.following]).toEqual([numbered(12, 20), true]);
  });

  describe('ends at the end of the file', () => {
    /** Three more lines, a poll after each: a page that follows shows them all. */
    async function expectFollowing(fake: FakeFile, { file, shown }: Pick<Opened, 'file' | 'shown'>, next: number): Promise<void> {
      for (let line = next; line < next + 3; line++) {
        fake.append(lines(line, line));
        await file.poll();
      }
      await settled();
      expect(shown()).toEqual(numbered(next - 6, next + 2));
      expect([file.following, file.holdsEnd, file.pausedAtLimit]).toEqual([true, true, false]);
    }

    /** Calls `act` once, when bytes from `from` on are asked for. */
    function whenAsked(fake: FakeFile, from: number, act: () => void): void {
      const { bytes } = fake.requests;
      fake.requests.bytes = (start, to) => {
        if (start === from) {
          fake.requests.bytes = bytes;
          act();
        }
        return bytes(start, to);
      };
    }

    it('when the user goes there while the first part is read', async () => {
      const fake = new FakeFile(lines(1, 20));
      const file: TextFile = new TextFile({ requests: fake.requests, log: false, line: null, changed: () => undefined, maxLines: 9 });
      const shown = (): string[] => Array.from({ length: file.rows.length }, (_, row) => `${file.numberOf(file.rows.lineOf(row))}:${file.rows.text(row)}`);
      let end: Promise<void> | null = null;
      whenAsked(fake, 0, () => (end = file.goToEnd()));
      await file.poll();
      await end;
      await settled();
      expect(shown()).toEqual(numbered(12, 20));
      await expectFollowing(fake, { file, shown }, 21);
    });

    it('when the user goes there while an append that reaches the limit is read', async () => {
      const fake = new FakeFile(lines(1, 7));
      const opened = await open(fake, { ...LOG, maxLines: 9 });
      const { file, shown } = opened;
      file.pause();
      const held = file.rows.byteLength;
      fake.append(lines(8, 12));
      let end: Promise<void> | null = null;
      whenAsked(fake, held, () => (end = file.reachedEnd()));
      await file.poll();
      expect(end).not.toBeNull();
      await end;
      expect(shown()).toEqual(numbered(4, 12));
      await expectFollowing(fake, opened, 13);
    });

    it('when the request that takes the user there fails', async () => {
      const fake = new FakeFile(lines(1, 20));
      const opened = await open(fake, { maxLines: 9 });
      const { info } = fake.requests;
      fake.requests.info = () => {
        fake.requests.info = info;
        return Promise.reject(new Error('no answer'));
      };
      await opened.file.goToEnd();
      expect([opened.file.following, opened.file.holdsEnd]).toEqual([true, false]);
      await opened.file.poll();
      await settled();
      expect(opened.shown()).toEqual(numbered(12, 20));
      await expectFollowing(fake, opened, 21);
    });
  });

  it('shows a truncated and a rotated log', async () => {
    const fake = new FakeFile(lines(1, 9));
    const { file, shown } = await open(fake, LOG);
    fake.write('new\n');
    await file.poll();
    expect([shown(), file.following]).toEqual([['1:new'], true]);
    file.pause();
    fake.ino = '2';
    fake.write('other\n');
    await file.poll();
    expect([shown(), file.following, file.newLines]).toEqual([['1:other'], false, 0]);
  });
});

describe('encodings', () => {
  it('leaves the UTF-8 byte order mark out, also when the file grows', async () => {
    const fake = new FakeFile('\ufeffpривет\n');
    const { file } = await open(fake);
    fake.append('ещё\n');
    await file.poll();
    expect(file.rows.all()).toBe('pривет\nещё\n');
  });

  it('shows a character cut at the end of what was written once it is whole', async () => {
    const bytes = Buffer.from('a😀\n');
    const fake = new FakeFile(bytes.subarray(0, 3));
    const { file } = await open(fake);
    expect(file.rows.text(0)).toBe('a');
    fake.write(bytes);
    await file.poll();
    expect(file.rows.text(0)).toBe('a😀');
  });

  describe.each(['utf-16le', 'utf-16be'] as const)('%s', (encoding) => {
    function encode(text: string): Buffer {
      const bytes = Buffer.from(text, 'utf16le');
      return encoding === 'utf-16le' ? bytes : bytes.swap16();
    }

    function utf16(text: string): FakeFile {
      const fake = new FakeFile(encode(`\ufeff${text}`));
      fake.encoding = encoding;
      return fake;
    }

    it('is read whole and followed, also when half a character is written', async () => {
      // U+0A0A and U+0A00 hold bytes of a line break without being one.
      const fake = utf16('\u0a0aпривет\u0a00\r\n');
      const { file, shown } = await open(fake, { ...LOG, pieceBytes: 6 });
      expect(shown()).toEqual(['1:\u0a0aпривет\u0a00']);
      const more = encode('😀\n');
      fake.append(more.subarray(0, 3));
      await file.poll();
      fake.append(more.subarray(3));
      await file.poll();
      expect(shown()).toEqual(['1:\u0a0aпривет\u0a00', '2:😀']);
      expect(file.holdsEnd).toBe(true);
    });

    it('is read in part', async () => {
      const limits = { maxBytes: 51, pieceBytes: 10 };
      const start = await open(utf16(lines(1, 9)), limits);
      expect(start.shown().slice(0, 3)).toEqual(numbered(1, 3));
      expect(start.file.holdsEnd).toBe(false);
      const end = await open(utf16(lines(1, 9)), { ...LOG, ...limits });
      expect(end.shown()).toEqual(numbered(7, 9));
      const around = await open(utf16(lines(1, 9)), { line: 5, ...limits });
      expect(around.shown()).toContain('5:line 5');
      expect(around.file.holdsStart || around.file.holdsEnd).toBe(false);
    });
  });

  it('takes a cut UTF-16 line back and goes on after it', async () => {
    const encode = (text: string): Buffer => Buffer.from(text, 'utf16le');
    const fake = new FakeFile(encode('\ufeffone\n'));
    fake.encoding = 'utf-16le';
    const { file, shown } = await open(fake, { ...LOG, maxBytes: 11 });
    file.pause();
    // Six more bytes fit: two units and the first half of the pair.
    fake.append(encode('ab😀 more\n'));
    await file.poll();
    expect([shown(), file.pausedAtLimit]).toEqual([['1:one'], true]);
    fake.write(encode('\ufeffone\n'));
    await file.poll();
    fake.append(encode('b\n'));
    await file.poll();
    expect(shown()).toEqual(['1:one', '2:b']);
  });

  it('reads the file again when its encoding changes', async () => {
    const fake = new FakeFile('');
    const { file } = await open(fake);
    fake.encoding = 'utf-16le';
    fake.write(Buffer.from('\ufeffok\n', 'utf16le'));
    await file.poll();
    expect(file.rows.all()).toBe('ok\n');
  });
});
