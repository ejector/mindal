import { describe, expect, it } from 'vitest';
import { droppedPathsText, quotePath } from '../../src/renderer/drop';

describe('quotePath', () => {
  it('leaves plain POSIX paths as they are and single-quotes the rest', () => {
    expect(quotePath('/Users/me/file-1.txt', 'darwin')).toBe('/Users/me/file-1.txt');
    expect(quotePath('/tmp/a b', 'linux')).toBe(`'/tmp/a b'`);
    expect(quotePath(`/tmp/it's $HOME`, 'darwin')).toBe(`'/tmp/it'\\''s $HOME'`);
  });

  it('quotes for PowerShell on Windows', () => {
    expect(quotePath('C:\\Users\\me\\file.txt', 'win32')).toBe('C:\\Users\\me\\file.txt');
    expect(quotePath(`C:\\My Files\\it's.txt`, 'win32')).toBe(`'C:\\My Files\\it''s.txt'`);
  });
});

describe('droppedPathsText', () => {
  it('joins the quoted paths with spaces and skips files without a path', () => {
    expect(droppedPathsText(['/a', '', '/b c'], 'darwin')).toBe(`/a '/b c'`);
    expect(droppedPathsText([''], 'darwin')).toBe('');
  });
});
