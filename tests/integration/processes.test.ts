// The tests' own helper for processes (`tests/processes.ts`): it never takes one process for another.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isAsKnown, removeFolder, TestProcesses } from '../processes';
import { sanitizedEnv } from '../test-env';

const windows = process.platform === 'win32';
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

/** A process that does nothing, once it runs. */
async function idle(cwd?: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('runs'); setInterval(() => {}, 1000)", 'idle-one'], { cwd, env: sanitizedEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  children.push(child);
  await once(child.stdout!, 'data');
  return child;
}

/** Lets what was noted of a process say that it is one that had its PID before. */
function asIfEarlier(processes: TestProcesses, pid: number): void {
  (processes as unknown as { noted: Map<number, { proof: string }> }).noted.get(pid)!.proof = '116444736000000000';
}

describe('a noted process', () => {
  it('is known by more than its PID, and ended', async () => {
    const processes = new TestProcesses();
    const [first, second] = [processes.note((await idle()).pid), processes.note((await idle()).pid, { parent: process.pid, commandLine: 'idle-one' })];
    expect(processes.alive([first, second])).toEqual([first, second]);
    processes.signal(first, 'SIGKILL');
    await processes.untilEnded([first]);
    expect(processes.alive([first, second])).toEqual([second]);
    expect(() => processes.signal(first, 'SIGKILL')).toThrow(`Process ${first} has ended`);
    await processes.endAll();
    expect(children.map((child) => child.pid)).toEqual([first, second]);
    expect(() => processes.isAlive(second)).toThrow('was not noted');
  });

  it('is never another one that has its PID later', async () => {
    const child = await idle();
    const processes = new TestProcesses();
    const pid = processes.note(child.pid);
    asIfEarlier(processes, pid);
    expect(processes.isAlive(pid)).toBe(false);
    expect(() => processes.signal(pid, 'SIGKILL')).toThrow('has ended');
    await processes.untilEnded([pid], windows ? 5_000 : 100);
    await processes.endAll();
    expect(processes.isAlive(processes.note(child.pid))).toBe(true);
  });

  it('is refused when it cannot be the one that is meant', async () => {
    const processes = new TestProcesses();
    const { pid } = await idle();
    for (const wrong of [null, undefined, NaN, 0, 1, -5]) expect(() => processes.note(wrong)).toThrow('is no PID of a program');
    if (windows) expect(() => processes.note(pid, { thereAt: Date.now() - 60_000 })).toThrow('is another one by now');
    else {
      expect(() => processes.note(pid, { parent: pid! })).toThrow('is another one by now');
      expect(() => processes.note(pid, { commandLine: 'something else' })).toThrow('is another one by now');
    }
    expect(() => processes.signal(pid!, 'SIGKILL')).toThrow('was not noted');
  });

  it.runIf(!windows)('may be about to end, when the system no longer shows its command line', () => {
    const isIt = (commandLine: string, parent = 5): boolean => isAsKnown({ start: 'then', parent, commandLine }, { parent: 5, commandLine: '/tmp/a' });
    expect(['node /tmp/a', '', '<defunct>', '(node)', '(my program)'].map((line) => isIt(line))).toEqual([true, true, true, true, true]);
    expect(['node /tmp/b', '(node) /tmp/b', 'sh (b)'].map((line) => isIt(line))).toEqual([false, false, false]);
    expect(isIt('(node)', 6)).toBe(false);
  });
});

describe('the folder of a test', () => {
  it('is removed with all that is in it, or a message says who holds it', async () => {
    const folder = join(realpathSync(mkdtempSync(join(tmpdir(), 'mindal-rm-'))), 'held');
    mkdirSync(folder);
    writeFileSync(join(folder, 'file'), '');
    if (windows) {
      const child = await idle(folder);
      await expect(removeFolder(folder, 300)).rejects.toThrow(new RegExp(`Held by: (.*\\n)*${child.pid} .*idle-one`));
      const ended = once(child, 'exit');
      child.kill();
      await ended;
    }
    await removeFolder(join(folder, '..'));
    expect(existsSync(folder)).toBe(false);
  }, 60_000);
});
