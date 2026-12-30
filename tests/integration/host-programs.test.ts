// `mindal-host --programs` and `--end` on Windows, with real processes: which ones it takes for a
// session's, and which one it ends.
// The choice itself, over made-up tables, is tested in `host/src/pty/programs.rs`.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST_PROGRAM, isAlive, until } from '../host-process';
import { sanitizedEnv } from '../test-env';

const run = promisify(execFile);
const env = sanitizedEnv();
const started: number[] = [];

afterEach(() => {
  for (const pid of started.splice(0)) if (isAlive(pid)) process.kill(pid);
});

/** An idle shell in a console of its own without a window. */
const shell = (): ChildProcess => spawn('cmd.exe', ['/d'], { env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
const powershell = (command: string): ChildProcess => spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });

async function programs(pid: number): Promise<Array<{ pid: number; name: string }>> {
  const { stdout } = await run(HOST_PROGRAM, ['--programs', String(pid)], { env });
  return stdout.split('\n').filter(Boolean).map((line) => line.split('\t')).map(([number, , name]) => ({ pid: Number(number), name: name! }));
}

/** Starts a program in a hidden console by a process that ends then; the PIDs of both. */
async function orphan(): Promise<{ pid: number; parent: number }> {
  const starter = powershell(
    "$i = New-Object Diagnostics.ProcessStartInfo 'ping.exe', '-n 600 127.0.0.1'; $i.CreateNoWindow = $true; $i.UseShellExecute = $false; [Diagnostics.Process]::Start($i).Id",
  );
  let output = '';
  starter.stdout!.on('data', (data: Buffer) => (output += data.toString()));
  await once(starter, 'exit');
  const pid = await until('its PID is there', () => Number(/^\d+/.exec(output)?.[0]) || null);
  started.push(pid);
  return { pid, parent: starter.pid! };
}

describe.runIf(process.platform === 'win32')('mindal-host on Windows', () => {
  it('does not take a program for one of a shell that has the PID of its dead parent', async (test) => {
    // The system gives a number out again after a while, to a process or a thread: many wait for it.
    const strangers = new Map<number, number>();
    for (let round = 0; round < 5; round++) {
      for (const { pid, parent } of await Promise.all(Array.from({ length: 8 }, orphan))) strangers.set(parent, pid);
    }
    let reused: ChildProcess | undefined;
    let tries = 0;
    for (const end = Date.now() + 120_000; !reused && Date.now() < end; tries += 8) {
      const shells = Array.from({ length: 8 }, shell);
      reused = shells.find(({ pid }) => strangers.has(pid!));
      await Promise.all(shells.filter((one) => one !== reused).map((one) => (one.kill(), once(one, 'exit'))));
    }
    console.log(`One of ${strangers.size} PIDs was ${reused ? '' : 'not '}used again after ${tries} processes`);
    if (!reused) return test.skip('the system used none of the PIDs again');
    const pid = reused.pid!;
    const stranger = strangers.get(pid)!;
    started.push(pid);
    // The system names it as the parent of the other one's program.
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${stranger}').ParentProcessId`], { env });
    expect(Number(stdout)).toBe(pid);
    reused.stdin!.write('start /b ping -n 600 127.0.0.1\r\n');
    const own = await until('its own program is found', async () => (await programs(pid)).find((one) => /^ping/i.test(one.name) && one.pid !== stranger));
    started.push(own.pid);
    expect((await programs(pid)).map((one) => one.pid)).not.toContain(stranger);
  }, 240_000);

  it('ends a process only when it was there at the time it is told', async () => {
    const before = Date.now() - 60_000;
    const { pid } = shell();
    started.push(pid!);
    const end = (time: number): Promise<number> => run(HOST_PROGRAM, ['--end', String(pid), String(time)], { env }).then(() => 0, (error: { code: number }) => error.code);
    // As if another process had had its PID a minute ago.
    expect(await end(before)).toBe(1);
    expect(isAlive(pid!)).toBe(true);
    expect(await end(Date.now())).toBe(0);
    await until('it is gone', () => !isAlive(pid!));
    // There is none any more.
    expect(await end(Date.now())).toBe(0);
  });
});
