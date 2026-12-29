import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const windows = process.platform === 'win32';
const here = import.meta.dirname;
const electron = createRequire(import.meta.url)('electron');
const temp = mkdtempSync(join(tmpdir(), 'probe-'));
const host = join(here, 'target/release', windows ? 'host.exe' : 'host');
const shell = windows ? ['pwsh', '-NoLogo', '-NoProfile'] : ['/bin/bash', '--noprofile', '--norc'];
const loop = windows ? '1..9999 | % { "tick $_"; Start-Sleep -Milliseconds 200 }\r' : 'for i in $(seq 9999); do echo "tick $i"; sleep 0.2; done\r';
const env = windows ? { ...process.env } : { PATH: process.env.PATH, HOME: temp, TERM: 'xterm-256color', TMPDIR: tmpdir() };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lastTick = (text) => Math.max(0, ...[...text.matchAll(/tick (\d+)/g)].map((m) => Number(m[1])));

/** pid, parent and name of every process. */
function processes() {
  if (!windows) return execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/)).map(([pid, ppid, ...name]) => ({ pid: +pid, ppid: +ppid, name: name.join(' ') }));
  const json = execFileSync('pwsh', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'], { encoding: 'utf8', maxBuffer: 1e8 });
  return JSON.parse(json).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name }));
}
function below(pid) {
  const all = processes(), found = [];
  for (let next = [pid]; next.length;) { const kids = all.filter((p) => next.includes(p.ppid) && p.pid !== p.ppid); found.push(...kids); next = kids.map((p) => p.pid); }
  return found;
}
async function until(what, check, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (check()) return;
  throw new Error(`timed out: ${what}`);
}

async function run(starter, how) {
  const path = windows ? `\\\\.\\pipe\\probe-${process.pid}-${starter}-${how}` : join(temp, `${starter}-${how}`);
  const command = starter === 'electron' ? [electron, [join(here, 'launcher.cjs')]] : [process.execPath, [join(here, 'launcher.cjs')]];
  const launcher = spawn(...command, { env: { ...env, PROBE: JSON.stringify([how, path, loop, host, path, ...shell]) }, stdio: ['ignore', 'pipe', 'inherit'] });
  let log = '', gone = false, pid = 0, socket;
  launcher.stdout.on('data', (data) => { log += data; });
  launcher.on('exit', () => { gone = true; });
  try {
    await until(`the starter is ready (${log})`, () => /READY \d+/.test(log), 40000);
    pid = Number(log.match(/READY (\d+)/)[1]);
    const programs = below(pid);
    if (how === 'kill') windows ? execFileSync('taskkill', ['/F', '/PID', String(launcher.pid)]) : launcher.kill('SIGKILL');
    await until('the starter is gone', () => gone);
    await wait(3000);
    if (!alive(pid)) throw new Error('the host died with its starter');
    const dead = programs.filter((p) => !alive(p.pid) && /pwsh|bash/.test(p.name));
    if (dead.length) throw new Error(`the shell died: ${JSON.stringify(dead)}`);

    let text = '';
    socket = net.connect(path);
    socket.on('data', (data) => { text += data; });
    socket.on('error', () => {});
    await until('the history', () => lastTick(text) > 10);
    const first = lastTick(text);
    await until('new output', () => lastTick(text) > first + 3);
    socket.write('\x03');
    await wait(1500);
    const stopped = lastTick(text);
    await wait(1000);
    if (lastTick(text) !== stopped) throw new Error('Ctrl+C did not stop the loop');
    socket.write(windows ? '"an" + "swer"\r' : 'echo an""swer\r');
    await until('the answer to typed input', () => text.includes('answer'));
    socket.write('exit\r');
    await until('the host ends after exit', () => !alive(pid));
    await wait(500);
    const left = programs.filter((p) => alive(p.pid));
    if (left.length) throw new Error(`left behind: ${JSON.stringify(left)}`);
    return `ok    (tick ${first} on reconnect; under the host: ${programs.map((p) => p.name).join(', ')})`;
  } catch (error) {
    return `FAIL  ${error.message} | starter: ${log.trim()}`;
  } finally {
    socket?.destroy();
    if (!gone) launcher.kill('SIGKILL');
    for (const p of pid ? [...below(pid), { pid }] : []) try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ }
  }
}

const cases = [['node', 'quit'], ['node', 'kill'], ['electron', 'quit'], ['electron', 'kill']];
const results = await Promise.all(cases.map(([starter, how]) => run(starter, how)));
results.forEach((result, i) => console.log(cases[i].join(' ').padEnd(14), result));
process.exit(results.some((r) => r.startsWith('FAIL')) ? 1 : 0);
