import { describe, expect, it } from 'vitest';
import {
  findLinkCandidates,
  MAX_LINK_TEXT,
  MAX_PATH_CANDIDATES,
  pickLinks,
  type LinkCandidate,
  type PathKind,
} from '../../src/core/terminal-links';

type Files = Record<string, PathKind>;

/** `text` with these existing paths: its links as `[linked text, what opens]`. */
function links(text: string, files: string[] = [], windows = false): [string, string][] {
  const existing: Files = Object.fromEntries(files.map((file) => (file.endsWith('/') ? [file, 'folder'] : [file, 'file'])));
  for (const file of files) if (file.endsWith('/')) existing[file.slice(0, -1)] = 'folder';
  const candidates = findLinkCandidates(text, { windows });
  const picked = pickLinks(
    candidates,
    candidates.map((candidate) => (candidate.kind === 'path' ? (existing[candidate.path] ?? null) : null)),
  );
  return picked.map((link) => [
    text.slice(link.start, link.end),
    link.kind === 'url' ? link.url : [link.path, link.line, link.column].filter((part) => part !== null).join('|'),
  ]);
}

function paths(candidates: LinkCandidate[]): string[] {
  return candidates.flatMap((candidate) => (candidate.kind === 'path' ? [candidate.path] : []));
}

const A = 'src/a.ts';

describe('URLs', () => {
  const url = (text: string): string[] => links(text).map(([shown]) => shown);

  it('ends at white space, quotes, angle brackets, a pipe, a box and a backslash', () => {
    expect(url('see https://example.com/a?b=c#d now')).toEqual(['https://example.com/a?b=c#d']);
    expect(url('"https://a.com/x" \'http://b.com/y\' `https://c.com` <https://d.com/z>|https://e.com|')).toEqual([
      'https://a.com/x',
      'http://b.com/y',
      'https://c.com',
      'https://d.com/z',
      'https://e.com',
    ]);
    expect(url('│https://a.com/x│')).toEqual(['https://a.com/x']);
    expect(url('{\\"url\\":\\"https://a.com/x\\"}')).toEqual(['https://a.com/x']);
    expect(url('HTTPS://EXAMPLE.com/X')).toEqual(['HTTPS://EXAMPLE.com/X']);
  });

  it('leaves out trailing punctuation and unbalanced closing brackets', () => {
    expect(url('Go to https://a.com/x. Or https://a.com/y, https://a.com/z?!')).toEqual(['https://a.com/x', 'https://a.com/y', 'https://a.com/z']);
    expect(url('(https://a.com/x)')).toEqual(['https://a.com/x']);
    expect(url('(see https://en.wikipedia.org/wiki/A_(b)).')).toEqual(['https://en.wikipedia.org/wiki/A_(b)']);
    expect(url('[docs](https://a.com/x)[more](https://a.com/y)')).toEqual(['https://a.com/x', 'https://a.com/y']);
    expect(url('**https://a.com/x**')).toEqual(['https://a.com/x']);
    expect(url('见 https://a.com/x。')).toEqual(['https://a.com/x']);
    expect(url('http://[::1]:8080/x]')).toEqual(['http://[::1]:8080/x']);
  });

  it('ends at full-width punctuation, also with text right after it', () => {
    for (const mark of '，；：。、（）【】「」『』！？') expect(url(`请看https://a.com/x${mark}然后再看`), mark).toEqual(['https://a.com/x']);
    expect(url('https://a.com/x、https://b.com/y')).toEqual(['https://a.com/x', 'https://b.com/y']);
    expect(url('（https://a.com/语）然后')).toEqual(['https://a.com/语']);
    expect(links('https://a.com/x，src/a.ts', [A])).toEqual([
      ['https://a.com/x', 'https://a.com/x'],
      [A, A],
    ]);
  });

  it('must parse, and is only http and https', () => {
    expect(url('https:// http://x:99999/ ftp://a.com/x')).toEqual([]);
    expect(url('  ➜  Local:   http://localhost:5173/')).toEqual(['http://localhost:5173/']);
  });

  it('holds no path', () => {
    expect(links('https://a.com/src/a.ts (http://a.com/src/a.ts)', [A, '/src/a.ts', 'a.com/src/a.ts'])).toEqual([
      ['https://a.com/src/a.ts', 'https://a.com/src/a.ts'],
      ['http://a.com/src/a.ts', 'http://a.com/src/a.ts'],
    ]);
    expect(links('[src/a.ts](https://a.com/x)', [A])).toEqual([
      [A, A],
      ['https://a.com/x', 'https://a.com/x'],
    ]);
    // Another scheme's host and path are no file.
    expect(links('ssh://tmp/x git@host://tmp/x', ['/tmp/x', '//tmp/x', 'tmp/x'])).toEqual([]);
  });
});

describe('path forms', () => {
  it.each(['/etc/hosts', '~/notes.md', 'src/a.ts', './a', '../a', 'README.md', 'Makefile', '.gitignore', 'src/ключ.ts', '日本/語.md', 'a+b,c=d.txt', 'node_modules/@types/node/index.d.ts', '@types/node/index.d.ts'])(
    'finds %s',
    (path) => {
      expect(links(path, [path])).toEqual([[path, path]]);
      expect(links(`see ${path} here`, [path])).toEqual([[path, path]]);
    },
  );

  it('a missing path is no link', () => {
    expect(links('src/a.ts README.md /x', [])).toEqual([]);
  });

  it('a folder needs a separator in its text', () => {
    expect(links('src src/ docs/plans', ['src/', 'docs/plans/'])).toEqual([
      ['src/', 'src/'],
      ['docs/plans', 'docs/plans'],
    ]);
  });

  it('separators and dots alone are never looked up', () => {
    expect(paths(findLinkCandidates('/ // . .. ../.. ./... - + ...', { windows: false }))).toEqual([]);
  });

  it('Windows paths', () => {
    expect(links('C:\\x\\a.ts:4:2 and D:/y/b.ts', ['C:\\x\\a.ts', 'D:/y/b.ts'], true)).toEqual([
      ['C:\\x\\a.ts:4:2', 'C:\\x\\a.ts|4|2'],
      ['D:/y/b.ts', 'D:/y/b.ts'],
    ]);
    expect(links('path=C:\\x\\a.ts, (C:\\x\\a.ts) src\\a.ts:7: text', ['C:\\x\\a.ts', 'src\\a.ts'], true).map(([shown]) => shown)).toEqual([
      'C:\\x\\a.ts',
      'C:\\x\\a.ts',
      'src\\a.ts:7',
    ]);
    expect(links('C:\\x\\a.ts(42,7): error TS2322', ['C:\\x\\a.ts'], true)).toEqual([['C:\\x\\a.ts(42,7)', 'C:\\x\\a.ts|42|7']]);
    expect(links('"C:\\My Docs\\a.md" \\\\server\\share\\a.md /c/x/a.ts', ['C:\\My Docs\\a.md', '\\\\server\\share\\a.md', '/c/x/a.ts'], true)).toHaveLength(3);
    // No escapes there: the space ends the path.
    expect(links('C:\\x\\ a.ts', ['C:\\x\\', 'C:\\x a.ts'], true)).toEqual([['C:\\x\\', 'C:\\x\\']]);
  });

  it('file: URLs', () => {
    expect(links('at file:///x/my%20a.mjs:10:5', ['file:///x/my%20a.mjs'])).toEqual([['file:///x/my%20a.mjs:10:5', 'file:///x/my%20a.mjs|10|5']]);
    expect(links('(file:///C:/x/a.mjs:10:5)', ['file:///C:/x/a.mjs'], true)).toEqual([['file:///C:/x/a.mjs:10:5', 'file:///C:/x/a.mjs|10|5']]);
    // The path of another machine's URL is not looked up here.
    expect(paths(findLinkCandidates('file://other/etc/hosts', { windows: false }))).toEqual(['file://other/etc/hosts']);
  });
});

describe('positions', () => {
  it.each([
    ['src/a.ts:42', 'src/a.ts:42', '42'],
    ['src/a.ts:42:7', 'src/a.ts:42:7', '42|7'],
    ['src/a.ts:42-50', 'src/a.ts:42-50', '42'],
    ['src/a.ts(42)', 'src/a.ts(42)', '42'],
    ['src/a.ts(42,7)', 'src/a.ts(42,7)', '42|7'],
    ['src/a.ts(42, 7)', 'src/a.ts(42, 7)', '42|7'],
    ['"src/a.ts", line 42', 'src/a.ts", line 42', '42'],
    ['src/a.ts#L42', 'src/a.ts#L42', '42'],
    ['@src/a.ts#L42-50', 'src/a.ts#L42-50', '42'],
    ['"src/a.ts":42:7', 'src/a.ts":42:7', '42|7'],
    ["'src/a.ts':42", "src/a.ts':42", '42'],
    // A position ends the link, whatever follows.
    ['src/a.ts:42:import x', 'src/a.ts:42', '42'],
    ['src/a.ts:42:    x', 'src/a.ts:42', '42'],
    ['src/a.ts:42:7:text', 'src/a.ts:42:7', '42|7'],
    ['src/a.ts:42:7foo', 'src/a.ts:42', '42'],
    ['src/a.ts:42:<div>', 'src/a.ts:42', '42'],
    ['src/a.ts:42: error:', 'src/a.ts:42', '42'],
    ['src/a.ts:42.', 'src/a.ts:42', '42'],
    ['src/a.ts:42,', 'src/a.ts:42', '42'],
    ['src/a.ts:42:0', 'src/a.ts:42:0', '42'],
  ])('%s', (text, shown, position) => {
    expect(links(text, [A])).toEqual([[shown, `${A}|${position}`]]);
    expect(links(`  at ${text}`, [A])).toEqual([[shown, `${A}|${position}`]]);
  });

  it('text after a colon is no position', () => {
    expect(links('src/a.ts:text', [A])).toEqual([[A, A]]);
    expect(links('src/a.ts:42nd', [A])).toEqual([[A, A]]);
    expect(links('src/a.ts:0', [A])).toEqual([[A, A]]);
    expect(links('src/a.ts:1234567890', [A])).toEqual([[A, A]]);
    expect(links('src/a.ts:src/b.ts:3', [A, 'src/b.ts'])).toEqual([
      [A, A],
      ['src/b.ts:3', 'src/b.ts|3'],
    ]);
  });

  it('a name that itself looks like a position', () => {
    expect(links('report(42).pdf', ['report(42).pdf'])).toEqual([['report(42).pdf', 'report(42).pdf']]);
    expect(links('log-12:30.txt:7', ['log-12:30.txt'])).toEqual([['log-12:30.txt:7', 'log-12:30.txt|7']]);
  });
});

describe('surroundings', () => {
  it.each([
    '"src/a.ts"',
    "'src/a.ts'",
    '`src/a.ts`',
    '“src/a.ts”',
    '‘src/a.ts’',
    '«src/a.ts»',
    'Read(src/a.ts)',
    'Read(src/a.ts · lines 1-50)',
    '(src/a.ts)',
    '[src/a.ts]',
    '{src/a.ts}',
    '<src/a.ts>',
    '((src/a.ts))',
    '(src/a.ts),',
    '@src/a.ts',
    '"@src/a.ts"',
    '--file=src/a.ts',
    "path='src/a.ts'",
    'a=b=src/a.ts',
    'HEAD:src/a.ts',
    'src/a.ts.',
    'src/a.ts,',
    'src/a.ts;',
    'src/a.ts:',
    'src/a.ts?',
    'src/a.ts!',
    'src/a.ts...',
    'src/a.ts…',
    '**src/a.ts**',
    'src/a.ts*',
    '│src/a.ts│',
    '├──src/a.ts',
    '└─ src/a.ts ─┘',
    "require('src/a.ts').default",
    'foo(bar,src/a.ts)',
    '（src/a.ts），',
    'src/a.ts|',
    '>src/a.ts',
    '\ue5fasrc/a.ts\ue0b0',
    '[text](src/a.ts)',
    '{\\"file\\":\\"src/a.ts\\"}',
    "b'src/a.ts'",
    "open(f'src/a.ts')",
    "x = R'src/a.ts'",
    "[u'src/a.ts', rb'x', Br'y']",
    '{"text":"Read src/a.ts\\nnext"}',
    '"src/a.ts\\tnext\\nlast"',
    '"see src/a.ts.\\nNext"',
  ])('%s', (text) => {
    expect(links(text, [A])).toEqual([[A, A]]);
  });

  it('a path with brackets inside', () => {
    const page = 'app/[id]/page.tsx';
    const group = 'app/(group)/[...slug]/page.tsx';
    for (const path of [page, group]) {
      for (const text of [path, `Read(${path})`, `Read(${path} · lines 1-2)`, `(see ${path})`, `[${path}],`, `x=${path}`, `HEAD:${path}`, `a.ts,${path}`]) {
        expect(links(text, [path]), text).toEqual([[path, path]]);
      }
      expect(links(`${path}(4,2): error`, [path])).toEqual([[`${path}(4,2)`, `${path}|4|2`]]);
      expect(links(`${path}:4:text`, [path])).toEqual([[`${path}:4`, `${path}|4`]]);
      expect(links(`Error (${path}:4:2)`, [path])).toEqual([[`${path}:4:2`, `${path}|4|2`]]);
    }
  });

  it('a path with spaces in quotes, in parentheses, or escaped', () => {
    const path = 'my docs/a b.md';
    for (const text of [`"${path}"`, `'${path}'`, `\`${path}\``, `Read(${path})`, `Read(${path} · lines 1-5)`, `don't open "${path}"`, `don't open '${path}'`, `"x" "${path}" "y"`]) {
      expect(links(text, [path]), text).toEqual([[path, path]]);
    }
    expect(links(`Read(${path}:4)`, [path])).toEqual([[`${path}:4`, `${path}|4`]]);
    expect(links(`"${path}:4:2"`, [path])).toEqual([[`${path}:4:2`, `${path}|4|2`]]);
    expect(links(`File "${path}", line 4, in f`, [path])).toEqual([[`${path}", line 4`, `${path}|4`]]);
    expect(links('cat my\\ docs/a\\ b.md:4', [path])).toEqual([['my\\ docs/a\\ b.md:4', `${path}|4`]]);
    expect(links('ls a\\(1\\).md it\\\'s.md', ['a(1).md', "it's.md"])).toEqual([
      ['a\\(1\\).md', 'a(1).md'],
      ["it\\'s.md", "it's.md"],
    ]);
    expect(links(path, [path])).toEqual([]);
  });

  it('strings printed with their escapes', () => {
    const path = 'my docs/a b.ts';
    for (const windows of [false, true]) {
      expect(links(`{\\"file\\":\\"${path}\\"}`, [path], windows)).toEqual([[path, path]]);
      expect(links(`{\\\\\\"file\\\\\\":\\\\\\"${path}\\\\\\"}`, [path], windows)).toEqual([[path, path]]);
    }
    expect(links(`"${path}\\nnext line"`, [path])).toEqual([[path, path]]);
    expect(links('"cwd":"/work/repo\\n"', ['/work/repo/'])).toEqual([['/work/repo', '/work/repo']]);
    expect(links('"app/[id]/a.ts:4\\nnext app/[id]/a.ts\\nnext"', ['app/[id]/a.ts'])).toEqual([
      ['app/[id]/a.ts:4', 'app/[id]/a.ts|4'],
      ['app/[id]/a.ts', 'app/[id]/a.ts'],
    ]);
    // On Windows the backslash is a separator.
    expect(links('src\\new.ts', ['src/', 'src\\new.ts'], true)).toEqual([['src\\new.ts', 'src\\new.ts']]);
  });

  it('an apostrophe inside a word opens no quote', () => {
    expect(links("don't web's src/b's.ts", ["src/b's.ts"])).toEqual([["src/b's.ts", "src/b's.ts"]]);
    expect(paths(findLinkCandidates("web'src/a.ts", { windows: false }))).toEqual(["web'src/a.ts"]);
  });

  it.each(["src/a.ts's rules", 'see src/a.ts—which', 'src/a.ts–x', 'src/a.ts#install', '[x](src/a.ts#install)', "**src/a.ts**—it's", 'src/a.ts.—x', "src/a.ts's—x–y", 'src/a.ts#a–b', "(src/a.ts's)", '@src/a.ts#top', 'src/a.ts#L0'])(
    'prose and an anchor right after a path: %s',
    (text) => {
      expect(links(text, [A])).toEqual([[A, A]]);
    },
  );

  it('a path right after a dash of prose', () => {
    const b = 'src/b.ts';
    for (const dash of ['—', '–', '——']) {
      expect(links(`src/a.ts${dash}src/b.ts`, [A, b]), dash).toEqual([
        [A, A],
        [b, b],
      ]);
      for (const text of [`docs${dash}src/a.ts`, `${dash}src/a.ts`, `x${dash}src/a.ts${dash}y`, `x,docs${dash}src/a.ts.`, `(docs${dash}src/a.ts)`, `f(x)${dash}src/a.ts's`, `docs${dash}@src/a.ts`]) {
        expect(links(text, [A]), text).toEqual([[A, A]]);
      }
    }
    expect(links('see docs—README.md', ['README.md'])).toEqual([['README.md', 'README.md']]);
    expect(links('src/a.ts:4—src/b.ts:5:6', [A, b])).toEqual([
      ['src/a.ts:4', 'src/a.ts|4'],
      ['src/b.ts:5:6', 'src/b.ts|5|6'],
    ]);
    // The name after it may hold a dash too, and a longer name wins.
    expect(links('docs—src/a–b.md', ['src/a–b.md', 'b.md'])).toEqual([['src/a–b.md', 'src/a–b.md']]);
    expect(links('x,src/a—b.ts', ['src/a—b.ts', 'src/a', 'b.ts'])).toEqual([['src/a—b.ts', 'src/a—b.ts']]);
    // What follows brackets there is still a part of a path.
    expect(links('src/{a–b}/c.ts <dir–x>/c.ts', ['/c.ts', 'src/'])).toEqual([]);
  });

  it('an anchor after a name with a dash', () => {
    expect(links('docs/a–b.md#x–y', ['docs/a–b.md'])).toEqual([['docs/a–b.md', 'docs/a–b.md']]);
    expect(links('see [x](docs/a–b.md#x–y-z—w).', ['docs/a–b.md', 'docs/a'])).toEqual([['docs/a–b.md', 'docs/a–b.md']]);
  });

  it('a position before or after them', () => {
    expect(links("src/a.ts:42's src/a.ts:4—x", [A])).toEqual([
      ['src/a.ts:42', 'src/a.ts|42'],
      ['src/a.ts:4', 'src/a.ts|4'],
    ]);
  });

  it('a name that holds a dash, an anchor sign or a possessive is taken whole', () => {
    for (const name of ['src/a—b.ts', 'C#/a–b.cs', "src/bob's.ts", "bob's/a.ts", '#a.ts#', 'src/#a.ts#', "src/a.ts's"]) {
      expect(links(`see ${name} here`, [name, A, 'src/', 'C', 'bob', 'src/bob']), name).toEqual([[name, name]]);
      expect(links(`${name}—here`, [name, A, 'src/', 'C', 'bob', 'src/bob']), name).toEqual([[name, name]]);
    }
    // Missing names: neither the folder nor the word before is a link.
    expect(links("src/#a.ts# bob's/a.ts", ['src/', 'bob'])).toEqual([]);
  });

  it('a part of a longer path is no path', () => {
    const root = ['/usr/', '/usr/bin/', 'src/', '/bin/'];
    expect(links('<prefix>/bin ${HOME}/bin "$DIR"/bin $(pwd)/bin …/bin `pwd`/bin', root)).toEqual([]);
    expect(links('src/{a,b}.ts src/[x]/c.ts src/<name>.ts ssh://usr/bin', root)).toEqual([]);
    // Redirections, quotes and lists do start one.
    expect(links('x >/usr/bin "/usr/bin" b\'/usr/bin\' PATH=/usr/bin:/bin', root).map(([shown]) => shown)).toEqual(['/usr/bin', '/usr/bin', '/usr/bin', '/usr/bin', '/bin']);
  });
});

describe('what programs print', () => {
  const src = [A, 'src/b.ts', 'README.md'];
  const shown = (text: string, files = src): string[] => links(text, files).map(([linked]) => linked);

  it('Claude Code', () => {
    expect(shown('⏺ Update(src/a.ts)')).toEqual([A]);
    expect(shown('  ⎿  Read src/a.ts (42 lines)')).toEqual([A]);
    expect(shown('⏺ Bash(cat src/a.ts && head README.md)')).toEqual([A, 'README.md']);
    expect(shown('⏺ Search(pattern: "x", path: "src/b.ts")')).toEqual(['src/b.ts']);
    expect(shown("- `src/a.ts:42` — the scanner's entry, see src/b.ts:7-9.")).toEqual(['src/a.ts:42', 'src/b.ts:7-9']);
    expect(shown('│ > @README.md explain │')).toEqual(['README.md']);
  });

  it('compilers and test runners', () => {
    expect(shown("src/a.ts(42,7): error TS2322: Type 'x'")).toEqual(['src/a.ts(42,7)']);
    expect(shown('src/a.ts:42:7 - error TS2322: x')).toEqual(['src/a.ts:42:7']);
    expect(shown('  --> src/a.ts:4:5')).toEqual(['src/a.ts:4:5']);
    expect(shown(' ❯ src/a.ts:42:7')).toEqual(['src/a.ts:42:7']);
    expect(shown(' FAIL  src/a.ts > suite > test')).toEqual([A]);
    expect(shown('    at Object.<anonymous> (/x/a.js:5:3)', ['/x/a.js'])).toEqual(['/x/a.js:5:3']);
    expect(shown("a.rb:5:in `foo'", ['a.rb'])).toEqual(['a.rb:5']);
  });

  it('git diff, status and stat', () => {
    expect(links('diff --git a/src/a.ts b/src/b.ts', src)).toEqual([
      [A, A],
      ['src/b.ts', 'src/b.ts'],
    ]);
    expect(shown('--- a/src/a.ts')).toEqual([A]);
    expect(shown('  +++ b/src/b.ts')).toEqual(['src/b.ts']);
    expect(shown('--- "a/my file.ts"', ['my file.ts'])).toEqual(['my file.ts']);
    expect(shown('+++ b/my file.ts', ['my file.ts'])).toEqual(['my file.ts']);
    // A real folder `a` wins, and other lines keep their text.
    expect(shown('--- a/src/a.ts', [...src, 'a/src/a.ts'])).toEqual(['a/src/a.ts']);
    expect(shown('see a/src/a.ts')).toEqual([]);
    expect(shown('\tmodified:   src/a.ts')).toEqual([A]);
    expect(shown(' src/a.ts | 12 ++++---')).toEqual([A]);
    expect(shown('R  src/a.ts -> src/b.ts')).toEqual([A, 'src/b.ts']);
  });

  it('grep, Python and ls', () => {
    expect(shown("src/a.ts:42:import { x } from 'src/b.ts';")).toEqual(['src/a.ts:42', 'src/b.ts']);
    expect(shown('src/a.ts:const a = 1;')).toEqual([A]);
    expect(shown('  File "/x/my app.py", line 42, in <module>', ['/x/my app.py'])).toEqual(['/x/my app.py", line 42']);
    expect(shown('README.md   docs   package.json  src', ['README.md', 'package.json', 'docs/', 'src/'])).toEqual(['README.md', 'package.json']);
    expect(shown("'my file.txt'  run.sh*  link@", ['my file.txt', 'run.sh', 'link'])).toEqual(['my file.txt', 'run.sh', 'link']);
  });
});

describe('bounds', () => {
  it('reads only the candidates that touch the asked part', () => {
    const text = 'src/a.ts src/b.ts https://a.com/x README.md';
    const within = { start: 9, end: 17 };
    expect(findLinkCandidates(text, { windows: false, within })).toEqual([{ start: 9, end: 17, kind: 'path', path: 'src/b.ts', line: null, column: null }]);
  });

  it('stops at the most characters and candidates', () => {
    const many = findLinkCandidates('a.ts '.repeat(5000), { windows: false });
    expect(many).toHaveLength(MAX_PATH_CANDIDATES);
    expect(findLinkCandidates(`${' '.repeat(MAX_LINK_TEXT)}a.ts`, { windows: false })).toEqual([]);
  });

  const repeated = [
    ...['a', '/', '(', ')', '[a', 'a]', '(a)', ':1', 'a:1', "'", '"', '"a ', '”', '“a”', '.', '\\', '\\ ', '\\n', 'a\\n', '=', 'a=', '(a ', '@', '>/'],
    ...['—', 'a—', '#', 'a#', "a's", "'s—", 'a.—', '.*—', '(a)—', 'a—b,', 'a—#'],
    ...['https://', 'https://a(', 'https://a，', '#L1', 'a(1)', "b'a", '\\"a b'],
  ].map((unit): [string, (length: number) => string] => [`${unit}…`, (length) => unit.repeat(Math.ceil(length / unit.length))]);
  const nested = [
    ['(', 'a', ')'],
    ['(', 'a b', ')'],
    ['(a ', 'b', ' b)'],
    ['[a', '', 'a]'],
  ].map(([open, inner, close]): [string, (length: number) => string] => [
    `${open}${open}…${inner}…${close}${close}`,
    (length) => {
      const depth = Math.floor(length / (open!.length + close!.length));
      return open!.repeat(depth) + inner + close!.repeat(depth);
    },
  ]);

  it.each([...repeated, ...nested])('a long line of %j takes linear time', (_name, make) => {
    // Four times the text takes about 4 times as long when linear (7 at most here), 16 when quadratic.
    // Other load only adds time, so the best of several runs counts, and a bad ratio gets more runs.
    const texts = [make(MAX_LINK_TEXT / 8), make(MAX_LINK_TEXT / 2)];
    for (const windows of [false, true]) {
      const best = [Infinity, Infinity];
      const ratio = (): number => best[1]! / best[0]!;
      for (let run = 0; run < 5 || (run < 25 && ratio() >= 11); run++) {
        texts.forEach((text, i) => {
          const started = performance.now();
          const candidates = findLinkCandidates(text, { windows });
          pickLinks(candidates, candidates.map(() => 'file'));
          best[i] = Math.min(best[i]!, performance.now() - started);
        });
      }
      expect(ratio()).toBeLessThan(11);
    }
  }, 30_000);
});

describe('pickLinks', () => {
  it('prefers the longer of two overlapping links, then the one with a position', () => {
    const path = (start: number, end: number, line: number | null): LinkCandidate => ({ start, end, kind: 'path', path: 'a/b', line, column: null });
    expect(pickLinks([path(0, 3, null), path(0, 5, 4), path(6, 9, null), path(6, 9, 2)], ['file', 'file', 'file', 'file'])).toEqual([
      { ...path(0, 5, 4), found: 'file' },
      { ...path(6, 9, 2), found: 'file' },
    ]);
  });
});
