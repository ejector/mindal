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

describe('walkDiff: hunkEnd', () => {
  it('tells whether each hunk has the lines it counts and a change', () => {
    const ends = (text: string) => {
      const whole: boolean[] = [];
      walkDiff(text, () => {}, (is) => whole.push(is));
      return whole;
    };
    expect(ends(DIFF)).toEqual([true]);
    expect(ends('@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n@@ -9 +9,0 @@\n-c')).toEqual([true, true]);
    expect(ends('@@ -1,2 +1,2 @@\n-a\n+b\n@@ -9 +9,0 @@\n-c\n')).toEqual([false, true]);
    expect(ends('@@ -1,2 +1,2 @@\n a\n b\n')).toEqual([false]);
    expect(ends('no hunk\n')).toEqual([]);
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
      expect(diffProblem(text)).toMatch(/is empty.*git printed an error.*mindal view diff --help.*committed on main itself.*--merge-base <first commit>\^/);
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

  it('refuses a submodule named without a diff (diff.submodule), alone and between files', () => {
    for (const line of [
      'Submodule my sub 5decbb3..c399ae0:\n  > s4',
      'Submodule sub 21493e2..e662dc3 (rewind):\n  < q',
      'Submodule sub 0000000...c399ae0 (new submodule)',
      'Submodule sub 5decbb3...0000000 (submodule deleted)',
      'Submodule sub contains modified content',
      'Submodule sub contains untracked content',
    ]) {
      for (const text of [line, `${line}\r\n`, `${DIFF}${line}\n${DIFF}`]) expect(diffProblem(text), text).toMatch(/submodule.*--submodule=short/);
    }
    // As `--submodule=short` writes it, and in a commit's message.
    const short = 'diff --git a/sub b/sub\nindex 5decbb3..c399ae0 160000\n--- a/sub\n+++ b/sub\n@@ -1 +1 @@\n-Subproject commit 5decbb3\n+Subproject commit c399ae0\n';
    expect(diffProblem(`commit 1\n\n    Submodule sub 5decbb3..c399ae0:\n\n${short}`)).toBeNull();
    expect(diffProblem(`Submodule sub is updated\n\n${short}`)).toBeNull();
  });

  it('refuses the files that diff -r only names, in any place, and leaves git’s own lines and messages alone', () => {
    const plain = 'diff -ru old/a new/a\n--- old/a\t2026-01-01\n+++ new/a\t2026-01-02\n@@ -1 +1 @@\n-x\n+y\n';
    const binaryGit = 'diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n';
    for (const line of [
      'Only in new: c',
      'Only in old/my dir: d.txt',
      'Binary files old/logo.png and new/logo.png differ',
      'File old/x is a directory while file new/x is a regular file',
      'File old/x is a regular empty file while file new/x is a directory',
      'Symbolic links old/l and new/l differ',
    ]) {
      for (const text of [`${plain}${line}\n`, `${plain}${line}`, `${line}\n${plain}`, `${plain}${line}\r\n${plain}`, `${DIFF}${line}\n`, `${binaryGit}${line}\n`]) {
        expect(diffProblem(text), text).toMatch(/diff -r.*git diff --no-index <old folder> <new folder>/);
      }
      // A message before git's files, and a changed line.
      expect(diffProblem(`commit 1\n\n${line}\n\n${DIFF}`)).toBeNull();
      expect(diffProblem(`${DIFF}\ncommit 2\n\n    ${line}\n\n${DIFF}`)).toBeNull();
      expect(diffProblem(DIFF.replace(' one', ` ${line}`))).toBeNull();
    }
    expect(diffProblem(`${DIFF}${binaryGit}${binaryGit}${DIFF}`)).toBeNull();
    expect(diffProblem(`${plain}diff -ru old/b new/b\n${plain.slice(plain.indexOf('---'))}`)).toBeNull();
  });

  it('refuses files of an unfinished merge named without their changes', () => {
    for (const text of ['* Unmerged path x.ts\n', `${DIFF}* Unmerged path my x.ts\n`]) {
      expect(diffProblem(text)).toMatch(/unfinished merge.*git diff HEAD/);
    }
  });

  it('refuses hunks without the lines they count: --word-diff, --color-words, a cut diff', () => {
    const header = (name: string) => `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n`;
    const words = `${header('x.txt')}@@ -1,4 +1,4 @@\none\ntwo [-words-]{+WORDS+} here\nthree\nfour\n`;
    // Every line begins with a space, so all of them look unchanged.
    const indented = `${header('i.txt')}@@ -1,2 +1,2 @@\n  a [-b-]{+B+}\n  c\n`;
    const porcelain = `${header('x.txt')}@@ -1,4 +1,4 @@\n one\n~\n two \n-words\n+WORDS\n  here\n~\n three\n~\n four\n~\n`;
    const coloured = `\x1b[1mdiff --git a/x b/x\x1b[m\n\x1b[1m--- a/x\x1b[m\n\x1b[1m+++ b/x\x1b[m\n\x1b[36m@@ -1 +1 @@\x1b[m\ntwo \x1b[31mwords\x1b[m\x1b[32mWORDS\x1b[m\n`;
    for (const text of [words, indented, porcelain, plainDiff(coloured), `${DIFF}${words}${DIFF}`, DIFF.slice(0, DIFF.indexOf('+TWO'))]) {
      expect(diffProblem(text), text).toMatch(/does not have the removed and added lines.*--word-diff.*--color-words/);
    }
    expect(diffProblem(DIFF.trimEnd())).toBeNull();
    // Part of a hunk quoted in a message before the diff.
    expect(diffProblem(`@@ -1,3 +1,3 @@\n-x\n\n${DIFF}`)).toBeNull();
  });

  it('is not misled by changed lines that look like a combined diff', () => {
    expect(diffProblem('diff --git a/n b/n\n--- a/n\n+++ b/n\n@@ -1,2 +1,2 @@\n diff --cc x\n-@@@ -1 -1 +1 @@@\n+b\n')).toBeNull();
  });
});
