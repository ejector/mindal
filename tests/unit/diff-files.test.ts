// The diff page's files, from texts as git 2.50 writes them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffFiles, fileMarks, MAX_HIGHLIGHT_LENGTH } from '../../src/diff-view/diff-files';
import { bundledLanguages, languageOf } from '../../src/diff-view/languages';
import { BY_EXTENSION, BY_NAME } from '../../src/viewer-page/text-names';

const HUNK = '@@ -1 +1 @@\n-a\n+b\n';

/** The one file of a diff, without the library's part. */
function file(text: string) {
  const files = diffFiles(text);
  expect(files).toHaveLength(1);
  const { diff, ...rest } = files[0]!;
  expect(diff.name).toBe(rest.path);
  return rest;
}

const PLAIN = { oldPath: null, kind: 'changed', added: 1, removed: 1, binary: false, mode: null };

/** A changed file, or one with what differs from that. */
function like(path: string, other: object = {}) {
  return { id: path, path, ...PLAIN, ...other };
}

// The library reports what it cannot read on the console.
beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => {
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe('diffFiles: kinds', () => {
  it('reads a changed file with its hunks', () => {
    const [changed] = diffFiles('diff --git a/src/x.ts b/src/x.ts\nindex 4cb29ea..ddc897f 100644\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -3,3 +3,4 @@ f()\n one\n-two\n+TWO\n+2\n three\n');
    expect(changed).toMatchObject(like('src/x.ts', { added: 2 }));
    expect(changed!.diff).toMatchObject({ type: 'change', lang: 'typescript', additionLines: ['one\n', 'TWO\n', '2\n', 'three\n'], deletionLines: ['one\n', 'two\n', 'three\n'] });
    expect(changed!.diff.prevName).toBeUndefined();
  });

  it('reads new and deleted files, empty ones too', () => {
    expect(file('diff --git a/n b/n\nnew file mode 100644\nindex 0000000..2d1c339\n--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+a\n+b\n')).toEqual(like('n', { kind: 'new', added: 2, removed: 0 }));
    expect(file('diff --git a/d b/d\ndeleted file mode 100644\nindex 587be6b..0000000\n--- a/d\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n')).toEqual(like('d', { kind: 'deleted', added: 0 }));
    expect(file('diff --git a/my dir/e f b/my dir/e f\nnew file mode 100644\nindex 0000000..e69de29\n')).toEqual(like('my dir/e f', { kind: 'new', added: 0, removed: 0 }));
    expect(file('diff --git a/e b/e\ndeleted file mode 100644\nindex e69de29..0000000\n')).toEqual(like('e', { kind: 'deleted', added: 0, removed: 0 }));
  });

  it('reads renamed and copied files, with and without changes', () => {
    const pure = 'diff --git a/old name.txt b/moved.txt\nsimilarity index 100%\nrename from old name.txt\nrename to moved.txt\n';
    expect(file(pure)).toEqual(like('moved.txt', { kind: 'renamed', oldPath: 'old name.txt', added: 0, removed: 0 }));
    expect(diffFiles(pure)[0]!.diff).toMatchObject({ type: 'rename-pure', prevName: 'old name.txt' });
    const changed = `diff --git a/a.ts b/b.ts\nsimilarity index 90%\nrename from a.ts\nrename to b.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/b.ts\n${HUNK}`;
    expect(file(changed)).toEqual(like('b.ts', { kind: 'renamed', oldPath: 'a.ts' }));
    expect(diffFiles(changed)[0]!.diff.type).toBe('rename-changed');
    expect(file('diff --git a/a.ts b/c.ts\nsimilarity index 100%\ncopy from a.ts\ncopy to c.ts\n')).toEqual(like('c.ts', { kind: 'copied', oldPath: 'a.ts', added: 0, removed: 0 }));
  });

  it('reads binary files in both forms', () => {
    const none = { added: 0, removed: 0, binary: true };
    expect(file('diff --git a/pic.png b/pic.png\nindex 1..2 100644\nBinary files a/pic.png and b/pic.png differ\n')).toEqual(like('pic.png', none));
    expect(file('diff --git a/my pic.png b/my pic.png\nnew file mode 100644\nindex 0..1\nBinary files /dev/null and b/my pic.png differ\n')).toEqual(like('my pic.png', { ...none, kind: 'new' }));
    const patch = `diff --git a/x.png b/x.png\nindex 1..2 100644\nGIT binary patch\nliteral 5\nMcmZQzWMT#Y01f~L\n\nliteral 5\nMcmZQzWMT#Y01f~L\n\ndiff --git a/y b/y\n--- a/y\n+++ b/y\n${HUNK}`;
    expect(diffFiles(patch).map(({ path, binary }) => [path, binary])).toEqual([['x.png', true], ['y', false]]);
  });

  it('reads a changed mode, alone and with changed lines', () => {
    const mode = { from: '100644', to: '100755' };
    expect(file('diff --git a/run it.sh b/run it.sh\nold mode 100644\nnew mode 100755\n')).toEqual(like('run it.sh', { added: 0, removed: 0, mode }));
    expect(file(`diff --git a/r.sh b/r.sh\nold mode 100644\nnew mode 100755\nindex 1..2\n--- a/r.sh\n+++ b/r.sh\n${HUNK}`)).toEqual(like('r.sh', { mode }));
  });
});

describe('fileMarks', () => {
  const marks = (text: string): string[] => fileMarks(diffFiles(text)[0]!);

  it('says what happened to a file besides its lines', () => {
    expect(marks(`diff --git a/x b/x\n--- a/x\n+++ b/x\n${HUNK}`)).toEqual([]);
    expect(marks('diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\n')).toEqual(['Renamed']);
    expect(marks('diff --git a/x b/x\nold mode 100644\nnew mode 100755\n')).toEqual(['Mode 100644 → 100755']);
    expect(marks('diff --git a/x.png b/x.png\nnew file mode 100644\nindex 0..1\nBinary files /dev/null and b/x.png differ\n')).toEqual(['New', 'Binary']);
  });

  it('names an empty file, new or deleted', () => {
    expect(marks('diff --git a/x b/x\nnew file mode 100644\nindex 0..e69de29\n')).toEqual(['New', 'Empty']);
    expect(marks('diff --git a/x b/x\ndeleted file mode 100644\nindex e69de29..0\n')).toEqual(['Deleted', 'Empty']);
  });
});

describe('diffFiles: names', () => {
  it('reads names with spaces, quotes, tabs and non-ASCII characters', () => {
    expect(file(`diff --git a/my dir/q.txt b/my dir/q.txt\n--- a/my dir/q.txt\t\n+++ b/my dir/q.txt\t\n${HUNK}`)).toEqual(like('my dir/q.txt'));
    const octal = String.raw`\320\270\320\274\321\217 1.txt`;
    expect(file(`diff --git "a/${octal}" "b/${octal}"\n--- "a/${octal}"\t\n+++ "b/${octal}"\t\n${HUNK}`)).toEqual(like('имя 1.txt'));
    expect(file(`diff --git "a/${octal}" "b/${octal}"\nold mode 100644\nnew mode 100755\n`).path).toBe('имя 1.txt');
    // `core.quotePath=false`
    expect(file(`diff --git a/имя.txt b/имя.txt\n--- a/имя.txt\n+++ b/имя.txt\n${HUNK}`)).toEqual(like('имя.txt'));
    const escaped = String.raw`ta\tb\"q\\.txt`;
    expect(file(`diff --git "a/${escaped}" "b/${escaped}"\n--- "a/${escaped}"\n+++ "b/${escaped}"\n${HUNK}`)).toEqual(like('ta\tb"q\\.txt'));
  });

  it('reads names without prefixes (diff.noprefix), a folder `a` too', () => {
    expect(file(`diff --git src/x.ts src/x.ts\nindex 1..2 100644\n--- src/x.ts\n+++ src/x.ts\n${HUNK}`)).toEqual(like('src/x.ts'));
    expect(file(`diff --git a/b.txt a/b.txt\n--- a/b.txt\n+++ a/b.txt\n${HUNK}`)).toEqual(like('a/b.txt'));
    expect(file('diff --git a/n o.txt a/n o.txt\nnew file mode 100644\n--- /dev/null\n+++ a/n o.txt\t\n@@ -0,0 +1 @@\n+x\n')).toEqual(like('a/n o.txt', { kind: 'new', removed: 0 }));
    expect(file('diff --git pic.png pic.png\nindex 1..2 100644\nBinary files pic.png and pic.png differ\n').path).toBe('pic.png');
  });

  it('reads the prefixes of diff.mnemonicPrefix and of a reversed diff', () => {
    for (const [old, now] of ['iw', 'ci', 'cw', '12', 'ba']) {
      expect(file(`diff --git ${old}/x y.ts ${now}/x y.ts\n--- ${old}/x y.ts\t\n+++ ${now}/x y.ts\t\n${HUNK}`)).toEqual(like('x y.ts'));
    }
    expect(file('diff --git i/gone w/gone\ndeleted file mode 100644\n--- i/gone\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n')).toEqual(like('gone', { kind: 'deleted', added: 0 }));
  });

  it('reads folders as prefixes (diff.srcPrefix, diff.dstPrefix), of different lengths too', () => {
    for (const now of ['new', 'changed']) {
      expect(file(`diff --git old/x y.ts ${now}/x y.ts\nindex 1..2 100644\n--- old/x y.ts\t\n+++ ${now}/x y.ts\t\n${HUNK}`)).toEqual(like('x y.ts'));
      expect(file(`diff --git old/s/n o ${now}/s/n o\nnew file mode 100644\n--- /dev/null\n+++ ${now}/s/n o\t\n@@ -0,0 +1 @@\n+x\n`)).toEqual(like('s/n o', { kind: 'new', removed: 0 }));
      expect(file(`diff --git old/r u.sh ${now}/r u.sh\nold mode 100644\nnew mode 100755\n`).path).toBe('r u.sh');
      expect(file(`diff --git old/p.png ${now}/p.png\nindex 1..2 100644\nBinary files old/p.png and ${now}/p.png differ\n`)).toMatchObject({ path: 'p.png', oldPath: null });
    }
    // Under git's own prefixes the folders are a part of the names (`git diff --no-index`).
    expect(file(`diff --git a/v1/x b/v2/x\n--- a/v1/x\n+++ b/v2/x\n${HUNK}`)).toEqual(like('v2/x', { oldPath: 'v1/x' }));
    expect(file(`diff --git /tmp/x /var/x\n--- /tmp/x\n+++ /var/x\n${HUNK}`)).toEqual(like('/var/x', { oldPath: '/tmp/x' }));
  });

  it('reads git diff --no-index: a new file, two files, two binary ones', () => {
    expect(file('diff --git a/tmp/un tracked.txt b/tmp/un tracked.txt\nnew file mode 100644\nindex 0000000..49fd79f\n--- /dev/null\n+++ b/tmp/un tracked.txt\t\n@@ -0,0 +1 @@\n+un\n')).toEqual(like('tmp/un tracked.txt', { kind: 'new', removed: 0 }));
    expect(file(`diff --git a/old.ts b/new.ts\nindex 1..2 100644\n--- a/old.ts\n+++ b/new.ts\n${HUNK}`)).toEqual(like('new.ts', { oldPath: 'old.ts' }));
    expect(file('diff --git a/pic.png b/new pic.png\nindex 1..2 100644\nBinary files a/pic.png and b/new pic.png differ\n')).toEqual(like('new pic.png', { oldPath: 'pic.png', added: 0, removed: 0, binary: true }));
  });

  it('reads diff -u with times after the names', () => {
    const plain = (name: string) => `--- a/${name}\t2026-12-31 01:00:00\n+++ b/${name}\t2026-12-31 01:01:00\n${HUNK}`;
    expect(diffFiles(`${plain('x y')}${plain('z')}`).map(({ path, added, removed }) => [path, added, removed])).toEqual([['x y', 1, 1], ['z', 1, 1]]);
    expect(file('--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+x\n')).toEqual(like('n', { kind: 'new', removed: 0 }));
  });
});

describe('diffFiles: several commits and unusual lines', () => {
  const commit = (id: string, message: string) => `commit ${id}\nAuthor: t <t@t>\nDate:   Thu Dec 31 01:07:19 2026 +0200\n\n    ${message}\n\n`;

  it('reads git show and git log -p, a file twice under two ids', () => {
    const x = `diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n${HUNK}`;
    const mode = 'diff --git a/m b/m\nold mode 100644\nnew mode 100755\n';
    const files = diffFiles(`${commit('b', 'rename from here\n    --- a/fake\n    +++ b/fake\n    @@ -1 +1 @@')}${x}${mode}\n${commit('a', 'one')}${x}`);
    expect(files.map(({ id, path, kind, added }) => [id, path, kind, added])).toEqual([
      ['x', 'x', 'changed', 1],
      ['m', 'm', 'changed', 0],
      ['x//2', 'x', 'changed', 1],
    ]);
  });

  it('keeps lines in a hunk that look like headers', () => {
    const [sql] = diffFiles('diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,4 +1,4 @@\n rename from x\n--- old comment\n+++ new counter\n Binary files a and b differ\n diff --git a/z b/z\n');
    expect(sql).toMatchObject(like('q.sql'));
    expect(sql!.diff.additionLines).toEqual(['rename from x\n', '++ new counter\n', 'Binary files a and b differ\n', 'diff --git a/z b/z\n']);
    expect(sql!.diff.deletionLines[1]).toBe('-- old comment\n');
  });

  it('reads an empty unchanged line written without its space (diff.suppressBlankEmpty)', () => {
    const [blank] = diffFiles('diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n');
    expect(blank).toMatchObject(like('b'));
    expect(blank!.diff.additionLines).toEqual(['a\n', '\n', 'c\n']);
  });

  it('keeps CRLF in a file’s lines and a missing newline at its end', () => {
    const [text] = diffFiles('diff --git a/t b/t\n--- a/t\n+++ b/t\n@@ -1,2 +1,2 @@\n x\r\n-end\n\\ No newline at end of file\n+end2\n\\ No newline at end of file\n');
    expect(text!.diff.additionLines).toEqual(['x\r\n', 'end2']);
    expect(text!.diff.deletionLines).toEqual(['x\r\n', 'end']);
    expect(text!.diff.hunks[0]).toMatchObject({ noEOFCRAdditions: true, noEOFCRDeletions: true });
    // A text without its last newline.
    expect(diffFiles('diff --git a/t b/t\n--- a/t\n+++ b/t\n@@ -1 +1 @@\n-a\n+b')[0]!.diff.additionLines).toEqual(['b']);
  });
});

describe('languages', () => {
  it('names a file’s language, and text for one the page does not have', () => {
    const cases = {
      'src/a.ts': 'typescript', 'a.tsx': 'tsx', 'a.vue': 'vue', 'a.svelte': 'svelte', 'Cargo.toml': 'toml', 'Cargo.lock': 'toml',
      'run.sh': 'shellscript', '.zshrc': 'shellscript', 'a.h': 'cpp', 'a.m': 'objective-c', 'a.pl': 'perl', 'a.yml': 'yaml',
      'build.gradle.kts': 'kotlin', Dockerfile: 'docker', 'x/Dockerfile.dev': 'docker', '.env.local': 'ini', Makefile: 'make',
      'x.TS': 'typescript', 'CMakeLists.txt': 'cmake', 'Makefile.am': 'make', 'Containerfile.dev': 'docker', Pipfile: 'toml',
      'a.sol': 'text', 'a.txt': 'text', LICENSE: 'text', constructor: 'text',
    };
    expect(Object.fromEntries(Object.keys(cases).map((name) => [name, languageOf(name)]))).toEqual(cases);
  });

  it('leaves a file with a very long part of the diff plain, and only that one', () => {
    const file = (name: string, line: string): string => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-a\n+${line}\n`;
    const files = diffFiles(file('a.ts', 'b') + file('b.ts', 'b'.repeat(MAX_HIGHLIGHT_LENGTH)) + file('c.ts', 'b'));
    expect(files.map(({ diff }) => diff.lang)).toEqual(['typescript', 'text', 'typescript']);
  });

  it('highlights every name that the text page highlights, in the same language', () => {
    // The text page's languages (highlight.js) that have another name here, or that it does not tell apart.
    const same: Record<string, string[]> = {
      bash: ['shellscript'], dockerfile: ['docker'], dos: ['bat'], ini: ['ini', 'toml'], javascript: ['javascript', 'jsx'], json: ['json', 'jsonc'],
      makefile: ['make'], markdown: ['markdown', 'mdx'], objectivec: ['objective-c'], protobuf: ['proto'], typescript: ['typescript', 'tsx'],
      vbnet: ['vb'], xml: ['xml', 'html', 'vue', 'svelte'],
    };
    const names = [...Object.entries(BY_EXTENSION).map(([extension, language]) => [`x.${extension}`, language] as const), ...Object.entries(BY_NAME)];
    for (const [name, language] of names) {
      for (const typed of [name, name.toUpperCase()]) expect(same[language] ?? [language], typed).toContain(languageOf(typed));
    }
  });

  it('has a grammar under each of its names, as the library asks for it', async () => {
    for (const [name, load] of Object.entries(bundledLanguages)) {
      const grammars = (await load()).default;
      expect(grammars.some((grammar) => grammar.name === name || grammar.aliases?.includes(name)), name).toBe(true);
    }
  }, 30_000);
});
