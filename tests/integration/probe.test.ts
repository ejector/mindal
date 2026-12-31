// Temporary: what Windows tells of the processes of a console, before and after it is closed.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { it } from 'vitest';
import { createProcessTableReader } from '../../src/core/process-table';
import { hostBackend, HOST_PROGRAM, wait } from '../host-process';
import { sanitizedEnv } from '../test-env';

const PROBE = resolve('host', 'target', 'release', 'probe.exe');
const env = sanitizedEnv();
const dump = (): string[] => execFileSync(PROBE, [], { encoding: 'utf8', env }).trim().split(/\r?\n/);
const log = (...lines: unknown[]): void => void process.stdout.write(`${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`);

/** The lines of the processes below `root` and of those named. */
function below(lines: string[], roots: number[]): string[] {
  const known = new Set(roots);
  for (let size = 0; size !== known.size; ) {
    size = known.size;
    for (const line of lines) if (known.has(Number(line.split('\t')[1]))) known.add(Number(line.split('\t')[0]));
  }
  return lines.filter((line) => known.has(Number(line.split('\t')[0])));
}

it.runIf(process.platform === 'win32')('probe', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mprobe-')));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  log(execFileSync(PROBE, ['time'], { encoding: 'utf8', env }));
  const kinds = join(dir, 'kinds.cjs');
  writeFileSync(join(dir, 'gui.vbs'), 'WScript.Sleep 60000');
  writeFileSync(kinds, `
const { spawn } = require('child_process');
const stay = "process.on('SIGHUP', () => {}); setInterval(() => {}, 1000)";
if (process.argv[2]) { process.on('SIGHUP', () => {}); }
const node = (tag, options) => { const c = spawn(process.execPath, ['-e', stay + '//' + tag], options); console.log(tag, c.pid); };
node('inherits', { stdio: 'inherit' });
node('hidden', { windowsHide: true, stdio: 'ignore' });
node('detached', { detached: true, stdio: 'ignore' });
console.log('gui', spawn('wscript.exe', [${JSON.stringify(join(dir, 'gui.vbs'))}], { stdio: 'ignore' }).pid);
console.log('window', spawn('cmd.exe', ['/d', '/c', 'start', 'cmd.exe', '/d', '/k', 'title x'], { stdio: 'inherit' }).pid);
setTimeout(() => { console.log('late starts'); node('late', { stdio: 'inherit' }); }, 6000);
setInterval(() => {}, 1000);
`);
  const backend = hostBackend(dataDir);
  const cwd = dir;
  const session = await backend.start({ id: 's_kinds', program: 'cmd.exe', args: '/d /k', cwd, env, cols: 80, rows: 24 });
  session.listen({});
  session.input(`node "${kinds}" deaf\r`);
  await wait(3000);
  const roots = [session.facts.pid];
  log('--- host', session.facts.pid, 'program', session.facts.programPid, await session.readText());
  let lines = below(dump(), roots);
  log('--- before the close', ...lines);
  const pids = lines.map((line) => Number(line.split('\t')[0]));
  try {
    log('--- programs', execFileSync(HOST_PROGRAM, ['--programs', String(session.facts.programPid)], { encoding: 'utf8', env }));
  } catch (error) {
    log(String(error));
  }
  void session.kill('SIGHUP');
  for (const ms of [100, 900, 1500, 3000, 3000]) {
    await wait(ms);
    lines = dump().filter((line) => pids.includes(Number(line.split('\t')[0])) || pids.includes(Number(line.split('\t')[1])));
    log(`--- ${ms} ms later`, ...lines);
  }
  await session.end();
  for (const pid of pids) try { process.kill(pid); } catch {}

  // The race.
  const chain = join(dir, 'chain.cjs');
  writeFileSync(chain, `const [, , name, depth] = process.argv; process.on('SIGHUP', () => {});
if (depth > 0) require('child_process').spawn(process.execPath, [__filename, name, depth - 1], { stdio: 'inherit' });
setInterval(() => {}, 1000);\n`);
  const table = createProcessTableReader();
  for (let i = 0; i < 60; i++) {
    const name = `race${i}`;
    const delay = (i % 30) * 8;
    const made = await backend.start({ id: `s_${name}`, program: 'cmd.exe', args: `/d /s /c "node "${chain}" ${name} 2"`, cwd, env, cols: 80, rows: 24 });
    made.listen({});
    await wait(delay);
    const at = Date.now();
    let listed = '';
    try {
      listed = execFileSync(HOST_PROGRAM, ['--programs', String(made.facts.programPid)], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\t/g, ' ').replace(/\r?\n/g, ' | ');
    } catch {
      listed = 'CANNOT BE TOLD';
    }
    const took = Date.now() - at;
    const closing = Date.now();
    await made.kill('SIGHUP');
    await wait(300);
    await made.kill('SIGKILL');
    await made.end();
    const ended = Date.now();
    await wait(300);
    const left = ((await table.readFresh()) ?? []).filter((entry) => entry.commandLine.includes(name + ' ') );
    const all = dump();
    log(`race ${delay} ms: list took ${took} ms: ${listed}; end took ${ended - closing}; left ${left.length}`);
    for (const { pid } of left) log(`   left ${all.find((line) => line.startsWith(`${pid}\t`))} closing at ${closing}`);
    for (const { pid } of left) try { process.kill(pid); } catch {}
  }
}, 600_000);
