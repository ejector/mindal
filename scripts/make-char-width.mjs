// Writes `src/core/char-width-table.ts` from what libghostty-vt, the terminal in `mindal-host`, says
// about every character; run `node scripts/make-char-width.mjs` again only after changing the
// library's version. tests/integration/char-width.test.ts compares the result with the library.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const CHARACTERS = 0x110000;
const END = 0xffffffff;
const VS15 = 0xfe0e;
const VS16 = 0xfe0f;

/** One character of each kind that joins others in its own way (UAX #29, with emoji modifiers as in UTS #51). */
const KINDS = {
  other: 0x61,
  prepend: 0x600,
  regional: 0x1f1e6,
  spacing: 0x903,
  hangulL: 0x1100,
  hangulV: 0x1160,
  hangulT: 0x11a8,
  hangulLV: 0xac00,
  hangulLVT: 0xac01,
  zwj: 0x200d,
  zwnj: 0x200c,
  extend: 0x300,
  linker: 0x94d,
  loneLinker: 0x1cf5,
  consonant: 0x915,
  emoji: 0xa9,
  emojiBase: 0x261d,
  modifier: 0x1f3fb,
};

execFileSync(process.execPath, [join(root, 'scripts', 'build-host.mjs'), '--check'], { stdio: 'inherit' });

/** For each character `make` puts into a sequence: how many characters share the first cell, and its width. */
function measure(make) {
  const sequence = make(0);
  const payload = new Uint32Array(CHARACTERS * (sequence.length + 1));
  for (let c = 0, i = 0; c < CHARACTERS; c++) {
    for (const character of make(c)) payload[i++] = character;
    payload[i++] = END;
  }
  const head = Buffer.alloc(5);
  head.write('U');
  head.writeUInt32LE(payload.byteLength, 1);
  const program = join(root, 'host', 'target', process.platform === 'win32' ? 'screen-check.exe' : 'screen-check');
  const answer = execFileSync(program, ['80', '24', '0'], { input: Buffer.concat([head, Buffer.from(payload.buffer)]), maxBuffer: 1 << 28 });
  return { count: (c) => answer[4 + 2 * c], width: (c) => answer[5 + 2 * c] };
}

// Which characters share a cell tells the kind: next to every kind, and in the longer sequences.
const contexts = Object.values(KINDS).flatMap((kind) => [measure((c) => [kind, c]), measure((c) => [c, kind])]);
const { consonant, linker, emoji, zwj } = KINDS;
contexts.push(...[(c) => [consonant, linker, c, consonant], (c) => [emoji, c, zwj, emoji], (c) => [emoji, zwj, c]].map(measure));
const signature = (c) => contexts.map(({ count }) => count(c)).join('');
const kinds = new Map(Object.entries(KINDS).map(([name, character]) => [signature(character), name]));
if (kinds.size !== Object.keys(KINDS).length) throw new Error('Two of the kinds do not differ');

const single = measure((c) => [c]);
const wide = measure((c) => [c, VS16]);
const narrow = measure((c) => [c, VS15]);
const isLVT = (c) => c > 0xac00 && c <= 0xd7a3 && (c - 0xac00) % 28 !== 0;

const groups = new Map();
for (let c = 0; c < CHARACTERS; c++) {
  // The variation selectors join like `extend`; src/core/char-width.ts knows the rest about them.
  const kind = c === VS15 || c === VS16 ? 'extend' : kinds.get(signature(c));
  if (!kind) throw new Error(`U+${c.toString(16)} is of no known kind`);
  const width = single.width(c);
  const styled = width === 1 ? wide.width(c) === 2 : width === 2 && narrow.width(c) === 1;
  if (kind === 'hangulLV' && isLVT(c)) throw new Error(`U+${c.toString(16)} is not where a Hangul LV is expected`);
  // The syllables LV and LVT take turns: one range, and char-width.ts puts the LV into it.
  const name = [kind === 'hangulLV' ? 'hangulLVT' : kind, width, styled].join();
  const ranges = groups.get(name) ?? groups.set(name, []).get(name);
  if (ranges.at(-1)?.end === c) ranges.at(-1).end++;
  else ranges.push({ start: c, end: c + 1 });
}
groups.delete('other,1,false');

const rows = [...groups].map(([name, ranges]) => {
  const [kind, width, styled] = name.split(',');
  let last = 0;
  const numbers = ranges.flatMap(({ start, end }) => {
    const gap = start - last;
    last = end;
    return [gap, end - start];
  });
  return `  ['${kind}', ${width}, ${styled}, '${numbers.map((number) => number.toString(36)).join(' ')}'],\n`;
});
writeFileSync(
  join(root, 'src', 'core', 'char-width-table.ts'),
  `// Written by scripts/make-char-width.mjs; do not edit.
// How characters join others, their width in columns, whether a variation selector (U+FE0E, U+FE0F)
// changes it, and where they are: gaps and lengths of ranges in base 36. The others are of the kind
// \`other\`, 1 column wide.
export type CharKind = ${Object.keys(KINDS).map((kind) => `'${kind}'`).join(' | ')};

export const CHARACTERS: readonly (readonly [CharKind, 0 | 1 | 2, boolean, string])[] = [
${rows.join('')}];
`,
);
