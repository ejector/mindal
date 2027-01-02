import { describe, expect, it } from 'vitest';
import { bottomLine, sizeText, type BottomLineState } from '../../src/viewer-page/bottom-line';

const MB = 1024 * 1024;

function line(state: Partial<BottomLineState>): [text: string, button: string | null] | null {
  const said = bottomLine({ log: false, empty: false, missing: false, following: false, holdsStart: true, holdsEnd: true, pausedAtLimit: false, newLines: 0, fileSize: 300 * MB, ...state });
  return said && [said.text, said.button];
}

describe("the bottom line's text", () => {
  it('says nothing of a text file shown whole', () => {
    expect(line({})).toBeNull();
  });

  it('says whether a log is followed, and counts what came while it is paused', () => {
    const log = { log: true };
    expect(line({ ...log, following: true })).toEqual(['Following', null]);
    expect(line(log)).toEqual(['Paused', 'Resume']);
    expect(line({ ...log, newLines: 1 })).toEqual(['Paused · 1 new line', 'Resume']);
    expect(line({ ...log, newLines: 12_345 })).toEqual(['Paused · 12,345 new lines', 'Resume']);
    expect(line({ ...log, holdsStart: false, holdsEnd: false, pausedAtLimit: true, newLines: 3 })).toEqual(['Paused · more new lines · Part of a 300 MB file', 'Resume']);
  });

  it('says the same of another file only once it is followed or lines came', () => {
    expect(line({ following: true })).toEqual(['Following', null]);
    expect(line({ newLines: 2 })).toEqual(['2 new lines', 'Go to end']);
    expect(line({ holdsEnd: false, pausedAtLimit: true, fileSize: 51 * MB })).toEqual(['More new lines · First part of a 51 MB file', 'Go to end']);
  });

  it('names the part shown of a large file', () => {
    expect(line({ holdsEnd: false })).toEqual(['First part of a 300 MB file', 'Go to end']);
    expect(line({ log: true, holdsStart: false, holdsEnd: false })).toEqual(['Paused · Part of a 300 MB file', 'Go to end']);
    expect(line({ holdsStart: false })).toEqual(['Last part of a 300 MB file', 'Go to end']);
    expect(line({ log: true, following: true, holdsStart: false })).toEqual(['Following · Last part of a 300 MB file', null]);
  });

  it('says that the end is on its way, and that the file is missing', () => {
    expect(line({ following: true, holdsEnd: false })).toEqual(['Reading the end…', null]);
    expect(line({ log: true, following: true, missing: true })).toEqual(['File not found: this is the text last read', null]);
    expect(line({ missing: true, empty: true })).toEqual(['File not found', null]);
  });

  it('gives sizes in the unit that fits', () => {
    expect([0, 700, 640 * 1024, MB, 49.6 * MB, 1023 * MB, 1.25 * 1024 * MB].map(sizeText)).toEqual(['1 KB', '1 KB', '640 KB', '1 MB', '50 MB', '1023 MB', '1.3 GB']);
  });
});
