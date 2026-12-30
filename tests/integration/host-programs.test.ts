// `mindal-host --programs` on Windows, with real processes: which ones it takes for a session's.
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

describe.runIf(process.platform === 'win32')('mindal-host --programs', () => {
  it('does not take a program for one of a shell that has the PID of its dead parent', async (test) => {
    const stranger = await orphan();
    // The system gives a number out again after a while.
    let reused: ChildProcess | undefined;
    let tries = 0;
    for (const end = Date.now() + 90_000; !reused && Date.now() < end; tries += 8) {
      const shells = Array.from({ length: 8 }, shell);
      reused = shells.find(({ pid }) => pid === stranger.parent);
      await Promise.all(shells.filter((one) => one !== reused).map((one) => (one.kill(), once(one, 'exit'))));
    }
    console.log(`The PID ${stranger.parent} was ${reused ? '' : 'not '}used again after ${tries} processes`);
    if (!reused) return test.skip('the system did not use the PID again');
    const pid = reused.pid!;
    started.push(pid);
    // The system names it as the parent of the other one's program.
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${stranger.pid}').ParentProcessId`], { env });
    expect(Number(stdout)).toBe(pid);
    reused.stdin!.write('start /b ping -n 600 127.0.0.1\r\n');
    const own = await until('its own program is found', async () => (await programs(pid)).find((one) => /^ping/i.test(one.name) && one.pid !== stranger.pid));
    started.push(own.pid);
    expect((await programs(pid)).map((one) => one.pid)).not.toContain(stranger.pid);
  }, 150_000);
});
