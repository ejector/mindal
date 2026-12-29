// Compares a screen restored by libghostty-vt with the one xterm.js would have had:
// `node compare.mjs <folder of recordings> [cuts per recording] [name…]`.
// At each cut the output so far goes through `screen-check`; its answer is written into an empty
// xterm.js (as the window does on attaching) and compared cell by cell with an xterm.js that got
// the output directly, then again after the rest of the recording was written to both.
// `serialize` is what Mindal does today: @xterm/addon-serialize of the direct terminal.
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';
import unicode11 from '@xterm/addon-unicode11';

const HISTORY = 10_000;
const [folder, cutsArg = '12', ...only] = process.argv.slice(2);
const write = (terminal, data) => new Promise((done) => terminal.write(data, done));
// WIDTHS=6 keeps xterm.js's default character widths (Unicode 6: an emoji takes one cell).
const terminal = (cols, rows) => {
  const made = new headless.Terminal({ cols, rows, scrollback: HISTORY, allowProposedApi: true });
  if (process.env.WIDTHS !== '6') { made.loadAddon(new unicode11.Unicode11Addon()); made.unicode.activeVersion = '11'; }
  return made;
};

function host(cols, rows) {
  const child = spawn(join(import.meta.dirname, '../target/release/screen-check'), [cols, rows, HISTORY], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buffered = Buffer.alloc(0), waiting = null;
  const answer = () => {
    if (!waiting || buffered.length < 4 || buffered.length < 4 + buffered.readUInt32LE()) return;
    const length = buffered.readUInt32LE(), data = buffered.subarray(4, 4 + length);
    buffered = buffered.subarray(4 + length);
    const done = waiting; waiting = null; done(data);
  };
  child.stdout.on('data', (data) => { buffered = Buffer.concat([buffered, data]); answer(); });
  const send = (type, payload = Buffer.alloc(0)) => {
    const head = Buffer.alloc(5); head.write(type); head.writeUInt32LE(payload.length, 1);
    child.stdin.write(Buffer.concat([head, payload]));
  };
  const ask = (type) => new Promise((done) => { waiting = done; send(type); answer(); });
  return { send, screen: () => ask('S'), end: () => child.stdin.end(),
    resize: (c, r) => { const b = Buffer.alloc(4); b.writeUInt16LE(c); b.writeUInt16LE(r, 2); send('Z', b); } };
}

// `31` and `38;5;1` are the same colour; xterm.js only stores them differently.
const color = (cell, kind) => (cell[`is${kind}Default`]() ? 'd' : cell[`is${kind}RGB`]() ? `#${cell[`get${kind}Color`]()}` : cell[`get${kind}Color`]());
const style = (c) => [c.isBold(), c.isItalic(), c.isDim(), c.isUnderline(), c.isBlink(), c.isInverse(), c.isInvisible(), c.isStrikethrough(), c.isOverline()].map((v) => (v ? 1 : 0)).join('');

function compareBuffers(a, b, cols) {
  const diff = { cells: 0, text: 0, wraps: 0, selectors: 0, rows: Math.abs(a.length - b.length), sample: null };
  const [ca, cb] = [a.getNullCell(), b.getNullCell()];
  for (let y = 0; y < Math.max(a.length, b.length); y++) {
    const [la, lb] = [a.getLine(y), b.getLine(y)];
    if (!la || !lb) continue;
    if (la.isWrapped !== lb.isWrapped) { diff.wraps++; diff.wrapSample ??= `row ${y}/${a.length} wrapped ${la.isWrapped}→${lb.isWrapped} "${la.translateToString(true).slice(0, 40)}"`; }
    for (let x = 0; x < cols; x++) {
      la.getCell(x, ca); lb.getCell(x, cb);
      // Known: libghostty-vt drops the emoji selector (U+FE0F) after a digit; counted apart.
      const [raw, tb] = [ca.getChars() || ' ', cb.getChars() || ' '];
      const ta = raw !== tb && raw.replace('\ufe0f', '') === tb ? tb : raw;
      if (ta !== raw) diff.selectors++;
      const text = ta !== tb || ca.getWidth() !== cb.getWidth();
      // The foreground of an empty cell is not seen unless it is inverted or lined.
      const blank = ta === ' ' && tb === ' ' && !ca.isInverse() && !cb.isInverse() && !ca.isUnderline() && !cb.isUnderline() && !ca.isStrikethrough() && !ca.isOverline();
      const look = color(ca, 'Bg') !== color(cb, 'Bg') || (!blank && (color(ca, 'Fg') !== color(cb, 'Fg') || style(ca) !== style(cb)));
      if (!text && !look) continue;
      diff.cells++; if (text) diff.text++;
      diff.sample ??= `row ${y}/${a.length} col ${x}: "${ta}" w${ca.getWidth()} fg${color(ca, 'Fg')} bg${color(ca, 'Bg')} ${style(ca)} → "${tb}" w${cb.getWidth()} fg${color(cb, 'Fg')} bg${color(cb, 'Bg')} ${style(cb)}`;
    }
  }
  return diff;
}

function compare(a, b) {
  const parts = [compareBuffers(a.buffer.normal, b.buffer.normal, a.cols)];
  if (a.buffer.active.type === 'alternate' && b.buffer.active.type === 'alternate') parts.push(compareBuffers(a.buffer.alternate, b.buffer.alternate, a.cols));
  const state = [];
  if (a.buffer.active.type !== b.buffer.active.type) state.push(`screen ${a.buffer.active.type}→${b.buffer.active.type}`);
  const [x, y] = [a.buffer.active, b.buffer.active];
  if (x.cursorX !== y.cursorX || x.cursorY !== y.cursorY) state.push(`cursor ${x.cursorX},${x.cursorY}→${y.cursorX},${y.cursorY}`);
  for (const [mode, value] of Object.entries(a.modes)) if (b.modes[mode] !== value) state.push(`${mode} ${value}→${b.modes[mode]}`);
  const sum = (key) => parts.reduce((n, p) => n + p[key], 0);
  return { cells: sum('cells'), text: sum('text'), wraps: sum('wraps'), selectors: sum('selectors'), rows: sum('rows'), state, sample: parts.map((p) => p.sample ?? p.wrapSample).find(Boolean) };
}
const clean = (d) => !d.cells && !d.wraps && !d.rows && !d.state.length;

async function check(name, cuts) {
  const { cols, rows, events } = JSON.parse(readFileSync(join(folder, `${name}.json`)));
  const steps = events.map((e) => (e.out ? Buffer.from(e.out, 'base64') : e.resize));
  const total = steps.reduce((n, s) => n + (Buffer.isBuffer(s) ? s.length : 0), 0);
  const at = Array.from({ length: cuts }, (_, i) => Math.round((total * (i + 1)) / cuts)); // the last one: the end
  const direct = terminal(cols, rows), engine = host(cols, rows), saver = new serialize.SerializeAddon();
  direct.loadAddon(saver);
  const restored = [], result = { name, cuts: 0, ghostty: [], serialize: [], bytes: 0, ms: 0 };
  let seen = 0;
  const cut = async () => {
    result.cuts++;
    const started = performance.now(), screen = Buffer.from(await engine.screen());
    result.ms = Math.max(result.ms, performance.now() - started); result.bytes = Math.max(result.bytes, screen.length);
    for (const [kind, data] of [['ghostty', screen], ['serialize', saver.serialize()]]) {
      const copy = terminal(direct.cols, direct.rows);
      await write(copy, data);
      result[kind].push({ at: seen, when: 'cut', ...compare(direct, copy) });
      if (at.length) restored.push({ kind, copy, at: seen });
    }
  };
  for (const step of steps) {
    if (!Buffer.isBuffer(step)) { direct.resize(...step); engine.resize(...step); for (const r of restored) r.copy.resize(...step); continue; }
    for (let from = 0; from < step.length;) {
      const to = at.length ? Math.min(step.length, from + at[0] - seen) : step.length, part = step.subarray(from, to);
      if (part.length) { engine.send('W', part); await Promise.all([direct, ...restored.map((r) => r.copy)].map((t) => write(t, part))); }
      seen += to - from; from = to;
      if (at.length && seen >= at[0]) { at.shift(); await cut(); }
    }
  }
  for (const r of restored) result[r.kind].push({ at: r.at, when: 'end', ...compare(direct, r.copy) });
  engine.end();
  return result;
}

const names = only.length ? only : readdirSync(folder).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
const results = await Promise.all(names.map((name) => check(name, Number(cutsArg))));
for (const r of results) {
  for (const kind of ['ghostty', 'serialize']) {
    const list = r[kind], bad = list.filter((d) => !clean(d)), max = (key) => Math.max(...list.map((d) => d[key]));
    console.log(`${r.name.padEnd(9)} ${kind.padEnd(9)} clean ${String(list.length - bad.length).padStart(2)}/${list.length}  worst: cells ${max('cells')} (text ${max('text')}) wraps ${max('wraps')} rows ${max('rows')} selectors ${max('selectors')}` + (kind === 'ghostty' ? `  | ${r.bytes} bytes, ${r.ms.toFixed(1)} ms` : ''));
    if (kind === 'ghostty') for (const d of bad.slice(0, Number(process.env.SHOW ?? 2))) console.log(`    @${d.at} ${d.when}: cells ${d.cells} wraps ${d.wraps} rows ${d.rows} ${d.state.join('; ')} | ${d.sample ?? ''}`);
  }
}
