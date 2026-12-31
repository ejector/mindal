// The diff page's changes and the steps between them, and the text copied from a diff.
import { describe, expect, it } from 'vitest';
import { ChangeSteps, changesOf, changesUpTo, DIFF_START, diffEnd, nearestLine, placeBelowTop, placeInNext, placeWithoutFile, startOf, stepFrom, type LinePlace, type Side, type ViewPlace } from '../../src/diff-view/changes';
import { copiedText, lineOf, wholeDiff, wordAt, type TextPlace } from '../../src/diff-view/diff-copy';
import { diffFiles } from '../../src/diff-view/diff-files';

// a.ts: lines 10-15 → 10-15, and at the end 40 → 40-41; b.png binary; c.ts new; d.ts loses its last line.
const FILES = diffFiles(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -10,5 +10,5 @@
 ten
-eleven
-twelve
+ELEVEN
+TWELVE
 thirteen
-fourteen
+FOURTEEN
@@ -40 +40,2 @@
 forty
+forty-one
diff --git a/b.png b/b.png
index 1..2 100644
Binary files a/b.png and b/b.png differ
diff --git a/c.ts b/c.ts
new file mode 100644
--- /dev/null
+++ b/c.ts
@@ -0,0 +1,2 @@
+const c = 1;
+c;
diff --git a/d.ts b/d.ts
--- a/d.ts
+++ b/d.ts
@@ -5 +4,0 @@ d
-five
`);

const place = (file: number, side: Side, line: number): LinePlace => ({ file, side, line });

describe('changesOf', () => {
  it('has one change for each run of changed lines', () => {
    expect(changesOf(FILES)).toEqual([
      { file: 0, side: 'deletions', oldLine: 11, removed: 2, newLine: 11, added: 2 },
      { file: 0, side: 'deletions', oldLine: 14, removed: 1, newLine: 14, added: 1 },
      { file: 0, side: 'additions', oldLine: 41, removed: 0, newLine: 41, added: 1 },
      { file: 2, side: 'additions', oldLine: 1, removed: 0, newLine: 1, added: 2 },
      { file: 3, side: 'deletions', oldLine: 5, removed: 1, newLine: 5, added: 0 },
    ]);
  });

  it('leaves out the changes of collapsed files', () => {
    expect(changesOf(FILES, new Set(['a.ts', 'd.ts'])).map(({ file }) => file)).toEqual([2]);
  });

  it('keeps a run whole that the library splits to pair similar lines', () => {
    const files = diffFiles('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,4 @@\n top\n-const value = one();\n+import one;\n+\n+const value = one(1);\n');
    expect(files[0]!.diff.hunks[0]!.hunkContent.length).toBeGreaterThan(2);
    expect(changesOf(files)).toEqual([{ file: 0, side: 'additions', oldLine: 2, removed: 1, newLine: 2, added: 3 }]);
  });
});

describe('steps between changes', () => {
  const changes = changesOf(FILES);
  const numberAt = (step: 1 | -1, at: LinePlace) => {
    const change = stepFrom(changes, at, step);
    return change && changes.indexOf(change) + 1;
  };

  it('goes through all changes over files, both ways, and stops at the ends', () => {
    let at: LinePlace = place(0, 'additions', 0);
    const there: number[] = [];
    for (let change = stepFrom(changes, at, 1); change; change = stepFrom(changes, at, 1)) {
      at = startOf(change);
      there.push(changesUpTo(changes, at));
    }
    expect(there).toEqual([1, 2, 3, 4, 5]);
    const back: number[] = [];
    for (let change = stepFrom(changes, at, -1); change; change = stepFrom(changes, at, -1)) {
      at = startOf(change);
      back.push(changesUpTo(changes, at));
    }
    expect(back).toEqual([4, 3, 2, 1]);
  });

  it('steps from any line: before, inside and after a change', () => {
    expect(numberAt(1, place(0, 'additions', 10))).toBe(1);
    expect(numberAt(-1, place(0, 'additions', 10))).toBeNull();
    // Inside a change: back to its own start, and on to the next.
    expect(numberAt(-1, place(0, 'deletions', 12))).toBe(1);
    expect(numberAt(-1, place(0, 'additions', 11))).toBe(1);
    expect(numberAt(1, place(0, 'additions', 11))).toBe(2);
    expect(numberAt(1, place(0, 'deletions', 40))).toBe(3);
    expect(numberAt(-1, place(0, 'additions', 13))).toBe(1);
    // A file without lines, and a removed line seen from the new side.
    expect(numberAt(1, place(1, 'additions', 0))).toBe(4);
    expect(numberAt(-1, place(1, 'additions', 0))).toBe(3);
    expect(numberAt(1, place(3, 'additions', 4))).toBe(5);
    expect(numberAt(-1, place(3, 'additions', 5))).toBe(5);
  });

  it('passes collapsed files by, also from inside one', () => {
    const open = changesOf(FILES, new Set(['c.ts']));
    expect(stepFrom(open, startOf(open[2]!), 1)?.file).toBe(3);
    expect(stepFrom(open, startOf(open[3]!), -1)?.file).toBe(0);
    expect(stepFrom(open, place(2, 'additions', 1), 1)?.file).toBe(3);
    expect(changesUpTo(open, place(2, 'additions', 1))).toBe(3);
    expect(open).toHaveLength(4);
  });

  it('has no step in a diff without changed lines', () => {
    expect(stepFrom([], place(0, 'additions', 1), 1)).toBeNull();
    expect(stepFrom([], place(0, 'additions', 1), -1)).toBeNull();
    expect(changesUpTo([], place(0, 'additions', 1))).toBe(0);
  });
});

describe('ChangeSteps', () => {
  const shown = (collapsed: string[] = []): ChangeSteps => {
    const steps = new ChangeSteps();
    steps.show(FILES, new Set(collapsed));
    return steps;
  };

  it('counts the changes and goes through them to both ends', () => {
    const steps = shown();
    expect([steps.number, steps.count, steps.next(-1)]).toEqual([0, 5, null]);
    const numbers = [1, 2, 3, 4, 5].map(() => (steps.step(1), steps.number));
    expect(numbers).toEqual([1, 2, 3, 4, 5]);
    expect(steps.step(1)).toBeNull();
    expect(steps.number).toBe(5);
    expect(steps.step(-1)).toMatchObject({ file: 2 });
    expect(steps.number).toBe(4);
  });

  it('goes on from where the reader went, and passes collapsed files by', () => {
    const steps = shown(['c.ts']);
    steps.moved(place(0, 'additions', 20));
    expect([steps.number, steps.count]).toEqual([2, 4]);
    steps.step(1);
    expect(steps.step(1)).toMatchObject({ file: 3 });
  });

  it('stays in the reader’s file when another diff comes, and goes on from where the file was when it is gone', () => {
    const steps = shown();
    steps.moved(place(2, 'additions', 1));
    steps.show(FILES.slice(2), new Set());
    expect([steps.number, steps.count]).toEqual([1, 2]);
    steps.show(FILES, new Set());
    steps.show([FILES[0]!, FILES[3]!], new Set());
    expect([steps.number, steps.next(1)?.file]).toEqual([3, 1]);
    steps.show(FILES.slice(0, 1), new Set());
    expect([steps.number, steps.count]).toEqual([3, 3]);
  });
});

describe('placeWithoutFile', () => {
  const [a, b, c, d] = FILES as [(typeof FILES)[0], (typeof FILES)[0], (typeof FILES)[0], (typeof FILES)[0]];

  it('is the next file that is left, else behind the last one before, else the start', () => {
    expect(placeWithoutFile([a, b, c, d], 1, [a, d])).toEqual(place(1, 'additions', 0));
    expect(placeWithoutFile([a, b, c], 1, [d, a])).toEqual(diffEnd([d, a]));
    expect(placeWithoutFile([a, b, c], 1, [a, d])).toEqual(place(1, 'additions', 0));
    expect(placeWithoutFile([a, b], 1, [c, d])).toEqual(DIFF_START);
  });
});

describe('placeInNext', () => {
  const [a, b, c, d] = FILES as [(typeof FILES)[0], (typeof FILES)[0], (typeof FILES)[0], (typeof FILES)[0]];
  const start: ViewPlace = { type: 'position', position: 0 };
  const line = (id: string, lineNumber: number, side?: Side): ViewPlace => ({ type: 'line', id, lineNumber, side, viewportOffset: 7 });

  it('keeps a height, a file and its end, and takes the nearest line', () => {
    for (const place of [start, { type: 'position', position: 90 }, { type: 'item', id: 'a.ts', viewportOffset: 5 }, { type: 'end', id: 'a.ts' }] as ViewPlace[]) {
      expect(placeInNext(place, [a, b], [c, a])).toEqual(place);
    }
    expect(placeInNext(line('a.ts', 12, 'deletions'), [a], [a])).toEqual(line('a.ts', 12, 'deletions'));
    expect(placeInNext(line('a.ts', 20), [a], [a])).toEqual(line('a.ts', 40, 'additions'));
    // A file without lines now.
    expect(placeInNext(line('b.png', 3), [b], [b])).toEqual(line('b.png', 3));
  });

  it('goes to the next file without the reader’s own, else to the end of the one before, else to the start', () => {
    for (const place of [line('b.png', 3), { type: 'item', id: 'b.png', viewportOffset: 5 }, { type: 'end', id: 'b.png' }] as ViewPlace[]) {
      expect(placeInNext(place, [a, b, c], [a, c])).toEqual({ type: 'item', id: 'c.ts', viewportOffset: 0 });
      expect(placeInNext(place, [a, b], [d, a])).toEqual({ type: 'end', id: 'a.ts' });
      expect(placeInNext(place, [a, b], [c, d])).toEqual(start);
    }
  });
});

describe('placeBelowTop', () => {
  it('stays at the top until the last screen of the way, and runs on to the view’s bottom there', () => {
    expect([0, 1200, 1600, 2000].map((top) => placeBelowTop(top, 2000, 800))).toEqual([0, 0, 400, 800]);
  });

  it('runs evenly over a way shorter than a screen', () => {
    expect([0, 1, 40, 80].map((top) => placeBelowTop(top, 80, 800))).toEqual([0, 10, 400, 800]);
    expect(placeBelowTop(81, 80, 800)).toBe(800);
    expect(placeBelowTop(0, 0, 800)).toBe(0);
  });
});

describe('nearestLine', () => {
  it('keeps a line that is there, else takes the next one, else the last', () => {
    const near = (line: number) => nearestLine(FILES[0]!, 'additions', line)?.line;
    expect([near(12), near(1), near(20), near(99)]).toEqual([12, 10, 40, 41]);
    expect(nearestLine(FILES[0]!, 'deletions', 99)).toEqual({ side: 'deletions', line: 40 });
  });

  it('takes the other side of a new or a deleted file, and has none in a file without lines', () => {
    expect(nearestLine(FILES[2]!, 'deletions', 7)).toEqual({ side: 'additions', line: 1 });
    expect(nearestLine(FILES[3]!, 'additions', 7)).toEqual({ side: 'deletions', line: 5 });
    expect(nearestLine(FILES[1]!, 'additions', 7)).toBeNull();
  });
});

describe('copiedText', () => {
  const at = (file: number, side: Side, line: number, column = 0): TextPlace => ({ file, side, line, column });

  it('copies within a line and over lines, in either order', () => {
    expect(copiedText(FILES, at(0, 'additions', 13, 2), at(0, 'additions', 13, 6))).toBe('irte');
    expect(copiedText(FILES, at(0, 'additions', 13, 6), at(0, 'additions', 13, 2))).toBe('irte');
    expect(copiedText(FILES, at(0, 'deletions', 12, 3), at(0, 'additions', 11, 3))).toBe('lve\nELE');
    expect(copiedText(FILES, at(0, 'additions', 11, 3), at(0, 'deletions', 12, 3))).toBe('lve\nELE');
  });

  it('copies one column in the order it shows, removed lines before added ones, over hunks', () => {
    expect(copiedText(FILES, at(0, 'additions', 10), at(0, 'additions', 41, 5))).toBe(
      'ten\neleven\ntwelve\nELEVEN\nTWELVE\nthirteen\nfourteen\nFOURTEEN\nforty\nforty',
    );
  });

  it('copies one side of two columns', () => {
    expect(copiedText(FILES, at(0, 'deletions', 10, 1), at(0, 'deletions', 14, 4), 'deletions')).toBe('en\neleven\ntwelve\nthirteen\nfour');
    expect(copiedText(FILES, at(0, 'additions', 10, 1), at(0, 'additions', 14, 4), 'additions')).toBe('en\nELEVEN\nTWELVE\nthirteen\nFOUR');
  });

  it('puts each further file’s path before its lines, also of a file without lines', () => {
    expect(copiedText(FILES, at(0, 'additions', 41, 6), at(2, 'additions', 1, 5))).toBe('one\n\nb.png\n\nc.ts\nconst');
    expect(copiedText(FILES, at(2, 'additions', 1, 5), at(0, 'additions', 41, 6))).toBe('one\n\nb.png\n\nc.ts\nconst');
    expect(copiedText(FILES, at(2, 'additions', 0), at(3, 'deletions', 5, 4))).toBe('c.ts\nconst c = 1;\nc;\n\nd.ts\nfive');
  });

  it('goes on from the next line when a place’s line is not in the diff', () => {
    expect(copiedText(FILES, at(0, 'additions', 20, 3), at(0, 'additions', 40, 5))).toBe('forty');
    expect(copiedText(FILES, at(2, 'additions', 2), at(2, 'additions', 99, 1))).toBe('c;');
  });

  it('leaves out line ends, CRLF too, and copies nothing between equal places', () => {
    const crlf = diffFiles('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n one\r\n-two\r\n+2\r\n');
    expect(copiedText(crlf, at(0, 'additions', 1), at(0, 'additions', 2, 9), 'additions')).toBe('one\n2');
    expect(copiedText(crlf, at(0, 'additions', 1, 2), at(0, 'additions', 1, 2))).toBe('');
  });

  it('copies the whole diff, on both sides or on one', () => {
    const [first, last] = wholeDiff(FILES);
    const all = 'ten\neleven\ntwelve\nELEVEN\nTWELVE\nthirteen\nfourteen\nFOURTEEN\nforty\nforty-one\n\nb.png\n\nc.ts\nconst c = 1;\nc;\n\nd.ts\nfive';
    expect(copiedText(FILES, first, last)).toBe(all);
    expect(copiedText(FILES, last, first)).toBe(all);
    expect(copiedText(FILES, first, last, 'additions')).toBe('ten\nELEVEN\nTWELVE\nthirteen\nFOURTEEN\nforty\nforty-one\n\nb.png\n\nc.ts\nconst c = 1;\nc;\n\nd.ts');
    // A file without lines has its path, also as the only one.
    const pictures = FILES.slice(1, 2);
    expect(copiedText(pictures, ...wholeDiff(pictures))).toBe('b.png');
  });
});

describe('lineOf and wordAt', () => {
  it('gives a line’s text by its number on either side, and nothing for a line the diff does not have', () => {
    expect(lineOf(FILES[0]!, place(0, 'deletions', 12))).toBe('twelve');
    expect(lineOf(FILES[0]!, place(0, 'additions', 12))).toBe('TWELVE');
    expect(lineOf(FILES[0]!, place(0, 'deletions', 40))).toBe('forty');
    expect(lineOf(FILES[0]!, place(0, 'additions', 20))).toBe('');
    expect(lineOf(FILES[1]!, place(1, 'additions', 0))).toBe('');
  });

  it('finds the word, the spaces or the signs at a character', () => {
    const word = (text: string, index: number): string => text.slice(...wordAt(text, index));
    expect(word('  naïve_2.run(x) ', 4)).toBe('naïve_2');
    expect(word('  naïve_2.run(x) ', 9)).toBe('.');
    expect(word('  naïve_2.run(x) ', 0)).toBe('  ');
    expect(word('a === b', 3)).toBe('===');
    expect(word('слово дело', 7)).toBe('дело');
    expect(word('ab', 2)).toBe('');
    expect(wordAt('ab', 9)).toEqual([2, 2]);
  });
});
