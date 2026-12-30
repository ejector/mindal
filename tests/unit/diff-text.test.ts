// The diff page's text module: git's colouring and CRLF taken out, and what is refused.
import { describe, expect, it } from 'vitest';
import { diffProblem, plainDiff, walkDiff } from '../../src/diff-view/diff-text';

const DIFF = `diff --git a/x.ts b/x.ts
index 4cb29ea..ddc897f 100644
--- a/x.ts
+++ b/x.ts
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
`;

function kinds(text: string): string[] {
  const lines: string[] = [];
  walkDiff(text, (start, end, kind) => lines.push(`${kind[0]} ${text.slice(start, end)}`));
  return lines;
}

describe('walkDiff', () => {
  it('counts a hunk’s lines, so that text which looks like a header stays in it', () => {
    const text = [
      'diff --git a/q.sql b/q.sql',
      '--- a/q.sql',
      '+++ b/q.sql',
      '@@ -1,3 +1,4 @@ select',
      ' diff --git a/z b/z',
      '--- a/old comment',
      '+++ b/new counter',
      '+@@ -1 +1 @@',
      ' select 2;',
      '\\ No newline at end of file',
      '--- outside',
    ].join('\n');
    expect(kinds(text).map((line) => line[0]).join('')).toBe('ooohbbbbbbo');
  });

  it('takes an empty line in a hunk for an unchanged one, and ends a cut hunk at any other line', () => {
    expect(kinds('@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n\n').map((line) => line[0]).join('')).toBe('hbbbbo');
    expect(kinds('@@ -1,9 +1,9 @@\n a\ndiff --git a/x b/x\n+++ b/x\n')).toEqual(['h @@ -1,9 +1,9 @@', 'b  a', 'o diff --git a/x b/x', 'o +++ b/x']);
  });
});

describe('plainDiff', () => {
  it('leaves a plain diff as it is', () => {
    expect(plainDiff(DIFF)).toBe(DIFF);
  });

  it('takes out the colours git put in, also around spaces it marks', () => {
    const coloured =
      '\x1b[1mdiff --git a/x.ts b/x.ts\x1b[m\n\x1b[1mindex 4cb29ea..ddc897f 100644\x1b[m\n\x1b[1m--- a/x.ts\x1b[m\n\x1b[1m+++ b/x.ts\x1b[m\n' +
      '\x1b[36m@@ -1,3 +1,3 @@\x1b[m\n one\x1b[m\n\x1b[31m-two\x1b[m\n\x1b[32m+\x1b[m\x1b[32mTWO\x1b[m\n three\x1b[m\n';
    expect(plainDiff(coloured)).toBe(DIFF);
    // `color.diff.meta` and `color.diff.frag` may be plain.
    expect(plainDiff(DIFF.replace('-two', '\x1b[31m-two\x1b[m'))).toBe(DIFF);
  });

  it('keeps colour codes in the changed files’ lines of a plain diff', () => {
    const snapshot = 'diff --git a/s.snap b/s.snap\n--- a/s.snap\n+++ b/s.snap\n@@ -1 +1 @@\n-\x1b[31mfail\x1b[0m\n+50%\r\x1b[32m+ ok\x1b[0m\n';
    expect(plainDiff(snapshot)).toBe(snapshot);
  });

  it('drops a byte order mark and the CR of header lines, not of the changed lines', () => {
    expect(plainDiff(`\ufeff${DIFF}`)).toBe(DIFF);
    expect(plainDiff('diff --git a/x b/x\r\n--- a/x\r\n+++ b/x\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n')).toBe(
      'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\r\n+b\r\n',
    );
    const crlfFile = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\r\n+b\r\n';
    expect(plainDiff(crlfFile)).toBe(crlfFile);
  });
});

describe('diffProblem', () => {
  it('accepts diffs of git and of diff -u, and files without hunks', () => {
    expect(diffProblem(DIFF)).toBeNull();
    expect(diffProblem('--- a.txt\t2026-01-01\n+++ b.txt\t2026-01-02\n@@ -1 +1 @@\n-x\n+y\n')).toBeNull();
    expect(diffProblem('diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n')).toBeNull();
    expect(diffProblem(`commit 38d4cc8\n\n    diff --cc in a message\n\n${DIFF}`)).toBeNull();
  });

  it('refuses an empty diff and says how committed work and new files get into one', () => {
    for (const text of ['', ' \n\n']) {
      expect(diffProblem(text)).toMatch(/is empty.*git diff --merge-base main.*git diff --no-index.*git printed an error/);
    }
  });

  it('refuses text that is no diff', () => {
    const stat = ' a.ts | 3 ++-\n 1 file changed, 2 insertions(+), 1 deletion(-)\n';
    for (const text of ['hello\nworld\n', stat, 'src/a.ts\nsrc/b.ts\n', '--- a rule\n+++ and more\n', '@@ -1 +1 @@\n-x\n+y\n']) {
      expect(diffProblem(text)).toMatch(/not a diff.*--stat or --name-only/);
    }
  });

  it('refuses a combined diff, also after normal files', () => {
    const body = 'index 3762249,36ef1ba..5742e7d\n--- a/k.txt\n+++ b/k.txt\n@@@ -1,1 -1,1 +1,1 @@@\n- S\n -B\n++M\n';
    for (const header of ['diff --cc k.txt', 'diff --combined k.txt']) {
      expect(diffProblem(`${header}\n${body}`)).toMatch(/combined diff.*git diff <merge>\^1 <merge>.*git diff HEAD/);
      expect(diffProblem(`${DIFF}${header}\n${body}`)).toMatch(/combined diff/);
    }
    expect(diffProblem(`${DIFF}@@@ -1,1 -1,1 +1,1 @@@\n++M\n`)).toMatch(/combined diff/);
  });

  it('is not misled by changed lines that look like a combined diff', () => {
    expect(diffProblem('diff --git a/n b/n\n--- a/n\n+++ b/n\n@@ -1,2 +1,2 @@\n diff --cc x\n-@@@ -1 -1 +1 @@@\n+b\n')).toBeNull();
  });
});
