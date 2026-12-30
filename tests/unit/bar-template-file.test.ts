// The bar template on disk: the user's `<dataDir>/bar.txt` or the default, `customizeBar`. Temp
// folders only.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { barText } from '../../src/core/bar';
import { BAR_TEMPLATE_BLOCKS, renderBarTemplate, withBarErrors } from '../../src/core/bar-template';
import { customizeBar, DEFAULT_BAR_TEMPLATE, MAX_BAR_TEMPLATE_BYTES, readBarTemplate } from '../../src/core/bar-template-file';

const root = mkdtempSync(join(tmpdir(), 'mindal-bartpl-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let count = 0;
function dataDir(): string {
  const dir = join(root, `d${++count}`);
  mkdirSync(dir);
  return dir;
}

const PLAN = { kind: 'subscription' as const, name: 'Pro', extraUsage: false };

describe('readBarTemplate', () => {
  it('gives the default without a bar.txt', () => {
    expect(readBarTemplate(dataDir())).toEqual({ text: DEFAULT_BAR_TEMPLATE, path: null, errors: [] });
    expect(readBarTemplate(join(root, 'missing-folder'))).toEqual({ text: DEFAULT_BAR_TEMPLATE, path: null, errors: [] });
  });

  it('the default has a line for every plan kind and the settings, and documents every block and colour', () => {
    for (const kind of ['subscription', 'extra', 'api', 'cloud', 'free']) expect(DEFAULT_BAR_TEMPLATE).toMatch(new RegExp(`^${kind}: `, 'm'));
    for (const block of BAR_TEMPLATE_BLOCKS) expect(DEFAULT_BAR_TEMPLATE).toContain(`{${block}}`);
    expect(DEFAULT_BAR_TEMPLATE).toContain('default, dim, green, yellow, red, blue');
    expect(DEFAULT_BAR_TEMPLATE).toContain('#rgb or #rrggbb');
    // The settings with their defaults, before the plan lines.
    // A Windows checkout may give the file CRLF line ends.
    expect(DEFAULT_BAR_TEMPLATE.replace(/\r\n/g, '\n')).toMatch(/^meters: used\nmeter width: 10\nmeter style: text\n\nsubscription: /m);
  });

  it("uses the user's file", () => {
    const dir = dataDir();
    writeFileSync(join(dir, 'bar.txt'), 'subscription: mine {plan}\n');
    const template = readBarTemplate(dir);
    expect(template).toEqual({ text: 'subscription: mine {plan}\n', path: join(dir, 'bar.txt'), errors: [] });
    expect(barText(renderBarTemplate(template.text, { statusLine: {}, plan: PLAN }, 0), 0)).toBe('mine Pro');
  });

  it('falls back to the default with a red item for a file larger than 64 KB', () => {
    const dir = dataDir();
    writeFileSync(join(dir, 'bar.txt'), `subscription: ${'x'.repeat(MAX_BAR_TEMPLATE_BYTES)}`);
    const template = readBarTemplate(dir);
    expect(template.text).toBe(DEFAULT_BAR_TEMPLATE);
    expect(template.errors).toEqual([{ type: 'text', text: 'bar.txt: larger than 64 KB, the default is used', color: 'red', title: 'bar.txt: larger than 64 KB, the default is used' }]);
    const items = withBarErrors(template.errors, renderBarTemplate(template.text, { statusLine: {}, plan: PLAN }, 0));
    // The default line starts with a spacer: it stands right after the error, without a `│`.
    expect(items.map((item) => item.type)).toEqual(['text', 'spacer', 'text']);
    expect(barText(items, 0)).toBe('bar.txt: larger than 64 KB, the default is used  Pro');
  });

  it('reads a file of exactly 64 KB', () => {
    const dir = dataDir();
    const text = `subscription: ${'x'.repeat(MAX_BAR_TEMPLATE_BYTES - 'subscription: '.length)}`;
    writeFileSync(join(dir, 'bar.txt'), text);
    expect(readBarTemplate(dir)).toMatchObject({ text, errors: [] });
  });

  it('falls back to the default with a red item for a file that cannot be read', () => {
    const dir = dataDir();
    mkdirSync(join(dir, 'bar.txt'));
    const template = readBarTemplate(dir);
    expect(template.text).toBe(DEFAULT_BAR_TEMPLATE);
    expect(template.path).toBeNull();
    // POSIX opens a folder and finds it is no file; Windows refuses to open it.
    expect(template.errors).toEqual([
      expect.objectContaining({ type: 'text', color: 'red', text: expect.stringMatching(/^bar\.txt: (not a regular file,|.*EISDIR.*;) the default is used$/) }),
    ]);
  });

  it.skipIf(process.platform === 'win32')('does not read a FIFO or a device, which would block or never end', () => {
    const fifo = dataDir();
    execFileSync('mkfifo', [join(fifo, 'bar.txt')]);
    expect(readBarTemplate(fifo)).toEqual({
      text: DEFAULT_BAR_TEMPLATE,
      path: null,
      errors: [{ type: 'text', text: 'bar.txt: not a regular file, the default is used', color: 'red', title: 'bar.txt: not a regular file, the default is used' }],
    });
    const device = dataDir();
    symlinkSync('/dev/zero', join(device, 'bar.txt'));
    expect(readBarTemplate(device).errors).toEqual([expect.objectContaining({ text: 'bar.txt: not a regular file, the default is used' })]);
  });

  it('shortens a long error message by characters', () => {
    // A path of over 200 characters; each folder name stays under Linux's 255 bytes (`é` is 2 in UTF-8).
    const dir = join(root, 'é'.repeat(100), 'é'.repeat(100));
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, 'bar.txt'));
    const [error] = readBarTemplate(dir).errors;
    if (error?.type !== 'text') throw new Error('no error item');
    expect([...error.text].length).toBeLessThanOrEqual(200);
    expect([...(error.title ?? '')].length).toBeLessThanOrEqual(500);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a file without read permission', () => {
    const dir = dataDir();
    const path = join(dir, 'bar.txt');
    writeFileSync(path, 'subscription: x');
    chmodSync(path, 0o000);
    try {
      expect(readBarTemplate(dir).errors).toEqual([expect.objectContaining({ color: 'red', text: expect.stringContaining('EACCES') })]);
    } finally {
      chmodSync(path, 0o644);
    }
  });
});

describe('customizeBar', () => {
  it('writes the default once and keeps an edited file', () => {
    const dir = dataDir();
    const path = join(dir, 'bar.txt');
    expect(customizeBar(dir)).toEqual({ path, created: true });
    expect(readFileSync(path, 'utf8')).toBe(DEFAULT_BAR_TEMPLATE);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o644);
    writeFileSync(path, 'api: edited');
    expect(customizeBar(dir)).toEqual({ path, created: false });
    expect(readFileSync(path, 'utf8')).toBe('api: edited');
    expect(readBarTemplate(dir)).toMatchObject({ text: 'api: edited', path });
  });

  it('creates a missing data folder', () => {
    const dir = join(root, 'new', 'data');
    expect(customizeBar(dir)).toEqual({ path: join(dir, 'bar.txt'), created: true });
    expect(readFileSync(join(dir, 'bar.txt'), 'utf8')).toBe(DEFAULT_BAR_TEMPLATE);
  });
});
