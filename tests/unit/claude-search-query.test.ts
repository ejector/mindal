import { describe, expect, it } from 'vitest';
import {
  GROUP_MATCHES_MAX,
  SEARCH_LENGTH_MAX,
  SEARCH_TERMS_MAX,
  SNIPPET_LEAD,
  SNIPPET_LEAD_MIN,
  SNIPPET_LENGTH,
  SNIPPET_SIGHT,
  matchConversation,
  parseSearch,
} from '../../src/core/claude-search-query';

const said = (...texts: string[]) => texts.map((text, n) => ({ n, text }));
/** The match of a query in a conversation of these messages (oldest first). */
const search = (query: string, ...texts: string[]) => matchConversation(said(...texts), parseSearch(query));
/** The marked pieces of the snippet a query gives. */
const marked = (query: string, ...texts: string[]) => {
  const match = search(query, ...texts);
  return match && match.snippet.marks.map(([start, end]) => match.snippet.text.slice(start, end));
};
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('parseSearch', () => {
  it('gives no terms when nothing is typed', () => {
    for (const text of ['', '  \n\t ', '"', '""', '" "', ' "" "']) expect(parseSearch(text)).toEqual([]);
    expect(matchConversation(said('anything'), [])).toBeNull();
  });

  it('keeps equal terms once', () => {
    expect(parseSearch('Tree tree "TREE" трёх Трех')).toHaveLength(2);
    expect(parseSearch('"split  view" "Split view" split')).toHaveLength(2);
  });

  it('ignores what is past the first 30 terms and 1000 characters', () => {
    const words = Array.from({ length: 1000 }, (_, i) => `w${i}.`);
    const terms = parseSearch(`w0. ${words.join(' ')}`);
    expect(terms).toHaveLength(SEARCH_TERMS_MAX);
    // The words after them do not have to occur.
    expect(matchConversation(said(words.slice(0, SEARCH_TERMS_MAX).join(' ')), terms)?.together).toBe(true);
    expect(matchConversation(said(words.slice(1).join(' ')), terms)).toBeNull();

    const long = 'x'.repeat(SEARCH_LENGTH_MAX - 1);
    expect(search(`${long}yz`, `${long}y`)).not.toBeNull();
    expect(search(`${long}yz`, long)).toBeNull();
    // Not cut inside a surrogate pair, which would match nothing.
    expect(search(`${long}😀`, long)).not.toBeNull();
  });

  it('takes a quote inside a word as plain text', () => {
    expect(marked('size="12"', 'set size="12" there')).toEqual(['size="12"']);
    expect(parseSearch('"one two"three')).toHaveLength(2);
  });
});

describe('matchConversation', () => {
  it('needs every word, in any order and in any message', () => {
    expect(search('sidebar tree', 'the tree of the sidebar')?.together).toBe(true);
    expect(search('sidebar tree', 'the tree', 'something else', 'the sidebar')?.together).toBe(false);
    expect(search('sidebar tree', 'the tree', 'something else')).toBeNull();
    expect(search('sidebar')).toBeNull();
  });

  it('finds a word inside a longer word', () => {
    expect(marked('настройк', 'Открой окно настройками')).toEqual(['настройк']);
    expect(marked('bar', 'the sidebar')).toEqual(['bar']);
  });

  it('finds an exact phrase, also over a line break', () => {
    expect(search('"split view"', 'view split')).toBeNull();
    expect(search('"split view"', 'a splitview')).toBeNull();
    expect(search('"split view"', 'open the split\n   view now')?.snippet).toEqual({ text: 'open the split view now', marks: [[9, 19]] });
    expect(search('"split\u00a0 view"', 'split view')).not.toBeNull();
  });

  it('runs an unclosed quote to the end, whatever space ends it', () => {
    expect(search('now "split view', 'now the split view')).not.toBeNull();
    expect(search('now "split view', 'now the view split')).toBeNull();
    expect(search('"split ', 'split.')).not.toBeNull();
  });

  it('ignores the letter case and takes е and ё as the same, in Cyrillic too', () => {
    expect(marked('ПРИВЕТ', 'привет, Привет')).toEqual(['привет', 'Привет']);
    expect(marked('ещё', 'Еще раз, ЕЩЁ раз')).toEqual(['Еще', 'ЕЩЁ']);
    expect(marked('ЕЛКА', 'ёлка')).toEqual(['ёлка']);
    expect(marked('é', 'e É')).toEqual(['É']);
  });

  it('finds composed text by decomposed letters', () => {
    const typed = 'йод ёж café'.normalize('NFD');
    expect(typed).not.toBe('йод ёж café');
    expect(marked(typed, 'Йод, еж и café')).toEqual(['Йод', 'еж', 'café']);
  });

  it('takes characters special in a regular expression as plain text', () => {
    for (const text of ['a.b', 'f(x)', '[a-z]+', 'c:\\dir\\new', '^start$', 'a|b', '{2,3}', 'why?', '*.ts', 'src/core', 'a-b', '\\d', '$&']) {
      expect(marked(text, `say ${text} here`), text).toEqual([text]);
    }
    expect(search('a.b', 'axb')).toBeNull();
    expect(search('\\d', '5')).toBeNull();
    expect(search('.', 'no dot')).toBeNull();
  });

  it('gives the same answer when the terms are used again', () => {
    const terms = parseSearch('tree view');
    const messages = said('a view of the tree');
    expect(matchConversation(messages, terms)).toEqual(matchConversation(messages, terms));
  });

  it('shows the newest message with all the words, else the newest with the most of them', () => {
    expect(search('red blue', 'red blue 0', 'blue red 1', 'red 2')).toMatchObject({ together: true, message: { n: 1 } });
    expect(search('red blue green', 'red 0', 'red blue 1', 'green blue 2', 'green 3')).toMatchObject({ together: false, message: { n: 2 } });
    expect(search('red blue', 'red 0', 'blue 1', 'none 2')).toMatchObject({ together: false, message: { n: 1 } });
  });
});

describe('the snippet', () => {
  const filler = (words: number) => Array.from({ length: words }, (_, i) => `word${i}`).join(' ');

  it('is the whole of a short message, on one line, without ellipses', () => {
    expect(search('two', '  one\n\n\ttwo   three \n')?.snippet).toEqual({ text: 'one two three', marks: [[4, 7]] });
  });

  it('marks every occurrence, overlapping and touching ones as one', () => {
    expect(search('abc bcd', 'abcd abc')?.snippet.marks).toEqual([[0, 4], [5, 8]]);
    expect(search('ab cd', 'abcd')?.snippet.marks).toEqual([[0, 4]]);
  });

  it('cuts a long text at words, with the offsets moved by the ellipsis', () => {
    const { text, marks } = search('needle', `${filler(100)}\nthe needle  here\n${filler(100)}`)!.snippet;
    expect(text).toMatch(/^…word\d+ .* the needle here word0 .* word\d+…$/);
    expect(marks.map(([start, end]) => text.slice(start, end))).toEqual(['needle']);
    expect(marks[0]![0]).toBeLessThanOrEqual(SNIPPET_LEAD + 1);
    expect(text.length).toBeGreaterThan(SNIPPET_LENGTH - 30);
    expect(text.length).toBeLessThanOrEqual(SNIPPET_LENGTH + 2);
  });

  it('has less text before words that stand apart, so that the last of them is in sight', () => {
    const lead = (apart: number): number => {
      const between = 'ab '.repeat(apart);
      const { text, marks } = search('red blue', `${filler(50)} red ${between}blue ${filler(50)}`)!.snippet;
      expect(marks.map(([start, end]) => text.slice(start, end))).toEqual(['red', 'blue']);
      const [[start], [, end]] = marks as [[number, number], [number, number]];
      // Out of sight only when the words with the least text before them are too long for it.
      if (end - start + SNIPPET_LEAD_MIN <= SNIPPET_SIGHT) expect(end, `${apart} words between`).toBeLessThanOrEqual(SNIPPET_SIGHT + 1);
      return start;
    };
    // `wordNN ` is 7 characters: the lead is cut at the start of such a word.
    expect(lead(0)).toBe(1 + 49);
    expect(lead(9)).toBe(1 + 35);
    expect(lead(15)).toBe(1 + 14);
    expect(lead(22)).toBe(1 + 7);
    expect(lead(38)).toBe(1 + 7);
    for (let apart = 0; apart < 38; apart++) lead(apart);
  });

  it('cuts only where text is left out', () => {
    expect(search('needle', `needle ${filler(100)}`)!.snippet.text).toMatch(/^needle word0 .*…$/);
    expect(search('needle', `${filler(100)} needle\n`)!.snippet.text).toMatch(/^…word\d+ .* needle$/);
    // Much whitespace beside the found word hides neither the ellipsis nor the text's end.
    const gap = ' '.repeat(5000);
    expect(search('needle', `before${gap}needle${gap}after`)!.snippet).toEqual({ text: '…needle…', marks: [[1, 7]] });
    expect(search('needle', `${gap}needle${gap}`)!.snippet).toEqual({ text: 'needle', marks: [[0, 6]] });
  });

  it('is taken where the words are closest', () => {
    const text = `red ${filler(100)} blue ${filler(100)} red one two blue ${filler(100)} blue red ${filler(100)}`;
    expect(search('red blue', text)!.snippet.text).toContain('blue red');
    expect(search('red blue', text.replace('blue red', ''))!.snippet.text).toContain('red one two blue');
  });

  it('shows as many of the words as fit when they are far apart', () => {
    const text = `red ${filler(100)} blue x green ${filler(100)}`;
    expect(marked('red blue green', text)).toEqual(['blue', 'green']);
    expect(marked('red green', `red ${filler(100)} green`)).toEqual(['red']);
  });

  it('looks at a limited number of matches in a long message, and still shows a word that comes late', () => {
    const looks = (query: string, text: string) => {
      const terms = parseSearch(query);
      let count = 0;
      for (const term of terms) {
        term.exec = (searched) => {
          count++;
          return RegExp.prototype.exec.call(term, searched);
        };
      }
      const { text: piece, marks } = matchConversation(said(text), terms)!.snippet;
      return { count, found: new Set(marks.map(([start, end]) => piece.slice(start, end))) };
    };
    const letters = 'a b c d e f g h i j k l m n o p q r s t u v w x y z';
    // Every letter apart from the others by dots: the whole alphabet never fits in one piece.
    const text = `${letters.replaceAll(' ', '.'.repeat(9))}${'.'.repeat(9)}`.repeat(1000);
    expect(text.length / 10).toBeGreaterThan(2 * GROUP_MATCHES_MAX);
    // Besides the limit: the first matches, those after the jump and the marks of the piece.
    const { count, found } = looks(letters, text);
    expect(count).toBeGreaterThan(GROUP_MATCHES_MAX);
    expect(count).toBeLessThan(2 * GROUP_MATCHES_MAX + 1000);
    expect(found.size).toBeGreaterThan(5);

    const late = looks('a needle', `${'a '.repeat(5 * GROUP_MATCHES_MAX)}needle ${'a '.repeat(5 * GROUP_MATCHES_MAX)}`);
    expect(late.found).toEqual(new Set(['a', 'needle']));
    expect(late.count).toBeLessThan(2 * GROUP_MATCHES_MAX + 1000);
  });

  it('shows a long phrase together with the words beside it', () => {
    const phrase = filler(40);
    const other = phrase.replaceAll('word', 'term');
    expect(phrase.length).toBeGreaterThan(SNIPPET_LENGTH);
    for (const text of [`${phrase} needle`, `needle ${phrase}`, `needle ${filler(100)} ${phrase} and needle ${filler(100)}`]) {
      expect(marked(`"${phrase}" needle`, text)?.toSorted()).toEqual(['needle', phrase]);
    }
    expect(marked(`red "${phrase}" blue`, `red ${phrase} blue`)).toEqual(['red', phrase, 'blue']);
    expect(marked(`"${phrase}" "${other}"`, `${phrase} and ${other}`)).toEqual([phrase, other]);
    // A word far from the phrase is still left out.
    expect(marked(`"${phrase}" needle`, `${phrase} ${'x '.repeat(100)}needle`)).toEqual(['needle']);
  });

  it('is no longer than its length for ordinary words, however far apart they are', () => {
    for (let gap = 0; gap < 50; gap++) {
      const { text } = search('red blue', `${filler(50)} red ${'ab '.repeat(gap)}blue ${filler(50)}`)!.snippet;
      expect(text.length, `${gap} words between`).toBeLessThanOrEqual(SNIPPET_LENGTH + 2);
    }
  });

  it('keeps the text beside the found word when it is one long run without spaces', () => {
    const url = `https://example.com/${'a1'.repeat(100)}`;
    const after = search('needle', `see needle ${url} and more`)!.snippet.text;
    expect(after).toMatch(/^see needle https:\/\/example\.com\/(a1)+a?…$/);
    expect(after.length).toBe(SNIPPET_LENGTH + 1);
    const before = search('needle', `see ${url} a needle`)!.snippet.text;
    expect(before).toMatch(/^…1?(a1)+ a needle$/);
    expect(before.indexOf('needle')).toBe(SNIPPET_LEAD + 1);
    const chinese = `我们使用 React ${'开发这个页面，需要注意'.repeat(30)}`;
    expect(search('React', chinese)!.snippet.text).toBe(`${chinese.slice(0, SNIPPET_LENGTH)}…`);
  });

  it('cuts inside a word only when the found word has no end near, never inside a surrogate pair', () => {
    for (const pad of ['', 'x']) {
      const { text, marks } = search('needle', `${'😀'.repeat(300)}${pad}needle${pad}${'😀'.repeat(300)}`)!.snippet;
      expect(text).toMatch(/^…😀.*😀…$/u);
      expect(text).not.toMatch(LONE_SURROGATE);
      expect(text.length).toBeLessThanOrEqual(SNIPPET_LENGTH + 3);
      expect(marks.map(([start, end]) => text.slice(start, end))).toEqual(['needle']);
    }
  });

  it('finds an emoji and marks the whole of it', () => {
    expect(marked('😀', 'a😀😁')).toEqual(['😀']);
  });

  it('does not mark its own ellipsis', () => {
    const { text, marks } = search('…', `${filler(100)} wait… ${filler(100)}`)!.snippet;
    expect(marks).toHaveLength(1);
    expect(text.slice(0, marks[0]![1])).toMatch(/wait…$/);
  });

  it('holds the whole of a found phrase longer than itself', () => {
    const phrase = filler(60);
    expect(marked(`"${phrase}"`, `before ${phrase} after`)).toEqual([phrase]);
  });
});
