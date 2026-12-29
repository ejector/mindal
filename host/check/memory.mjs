// Memory of `screen-check` processes and the time to give back a full screen: `node memory.mjs [count]`.
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
const count = Number(process.argv[2] ?? 20), [cols, rows, history] = [160, 45, 10_000];
const lines = (make) => Buffer.from(Array.from({ length: 11_100 }, (_, i) => make(i)).join('\r\n'));
const CONTENT = {
  empty: Buffer.alloc(0),
  'plain log': lines((i) => `[12:00:${i % 60}] line ${i} of a build log, with some words in it to reach about ninety characters`),
  'coloured, full width': lines((i) => Array.from({ length: 16 }, (_, k) => `\x1b[38;5;${(i + k * 7) % 256}mword${String(i % 10000).padStart(5, '0')}`).join('') + '\x1b[0m'),
};
const frame = (type, data = Buffer.alloc(0)) => { const h = Buffer.alloc(5); h.write(type); h.writeUInt32LE(data.length, 1); return Buffer.concat([h, data]); };
const ask = (child) => new Promise((done) => {
  const parts = []; let size = 0; const started = performance.now();
  const on = (d) => { parts.push(d); size += d.length; if (size < 4) return; const all = Buffer.concat(parts); if (size >= 4 + all.readUInt32LE()) { child.stdout.off('data', on); done({ ms: performance.now() - started, bytes: size - 4 }); } };
  child.stdout.on('data', on); child.stdin.write(frame('S'));
});
for (const [name, data] of Object.entries(CONTENT)) {
  const children = Array.from({ length: count }, () => spawn(join(import.meta.dirname, '../target/release/screen-check'), [cols, rows, history], { stdio: ['pipe', 'pipe', 'inherit'] }));
  for (const child of children) child.stdin.write(frame('W', data));
  await new Promise((done) => { let left = count; for (const child of children) { child.stdin.write(frame('R')); child.stdout.once('data', () => --left || done()); } });
  const before = children.map((c) => footprint(c.pid));
  await ask(children[0]);
  const { ms, bytes } = await ask(children[0]);
  const after = footprint(children[0].pid);
  const total = before.reduce((a, b) => a + b, 0);
  console.log(`${name.padEnd(21)} ${count} processes: ${total.toFixed(0)} MB in all, ${(total / count).toFixed(1)} MB each (after giving the screen back ${after.toFixed(1)}); screen ${(bytes / 1024).toFixed(0)} KB in ${ms.toFixed(1)} ms`);
  for (const child of children) child.stdin.end();
}
/** The memory macOS charges to a process (Activity Monitor's number), in MB. */
function footprint(pid) {
  const line = execFileSync('/usr/bin/footprint', ['-p', String(pid), '-f', 'bytes'], { encoding: 'utf8' }).match(/Footprint: (\d+) B/);
  return Number(line[1]) / 1048576;
}
