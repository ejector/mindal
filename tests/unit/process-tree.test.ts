// Which program runs in front of a shell, and who gets the signals to a program, from `ps` rows that
// the tests write.
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cachedReader, foregroundOf, parseForegroundTable, shareNext } from '../../src/core/process-tree';

/** What `ps` prints, null: it fails; and how often it ran. */
const ps = vi.hoisted(() => ({ rows: null as string[] | null, runs: 0 }));

vi.mock('node:child_process', () => ({
  execFile: (_file: string, _args: string[], _options: object, done: (error: Error | null, stdout: string) => void) => {
    ps.runs++;
    const { rows } = ps;
    // What it prints is how things were when it started.
    setImmediate(() => (rows ? done(null, rows.join('\n')) : done(new Error('no ps'), '')));
  },
}));

const table = (lines: string[]) => parseForegroundTable(lines.join('\n'));

describe('parseForegroundTable', () => {
  it('reads pid, pgid, tpgid and the rest of the line as the program, spaces included', () => {
    const rows = table([
      '    1     1    0 /sbin/launchd',
      '  500   500  612 -zsh',
      '  612   612  612 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
      '  700   700   -1 kworker/0:1',
      'garbage',
      '',
    ]);
    expect(rows).toEqual([
      { pid: 1, pgid: 1, tpgid: 0, comm: '/sbin/launchd' },
      { pid: 500, pgid: 500, tpgid: 612, comm: '-zsh' },
      { pid: 612, pgid: 612, tpgid: 612, comm: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron' },
      { pid: 700, pgid: 700, tpgid: -1, comm: 'kworker/0:1' },
    ]);
  });
});

describe('foregroundOf', () => {
  it('is null while the shell itself is in the foreground (helpers under it do not count)', () => {
    const rows = table(['100 100 100 -zsh', '101 101 100 gitstatusd', '102 102 100 /bin/sleep']);
    expect(foregroundOf(rows, 100)).toBeNull();
  });

  it('names the leader of the foreground group, by its basename', () => {
    const rows = table(['100 100 200 /bin/zsh', '200 200 200 /usr/local/bin/claude', '201 200 200 node']);
    expect(foregroundOf(rows, 100)).toBe('claude');
  });

  it('names another member of the group when the leader is gone, null when none is left', () => {
    expect(foregroundOf(table(['100 100 200 bash', '201 200 200 npm', '202 200 200 node']), 100)).toBe('npm');
    expect(foregroundOf(table(['100 100 200 bash']), 100)).toBeNull();
  });

  it('is null without a foreground group (tpgid 0 or -1) or when the shell is not in the table', () => {
    expect(foregroundOf(table(['100 100 0 bash', '0 0 0 kernel_task']), 100)).toBeNull();
    expect(foregroundOf(table(['100 100 -1 bash', '1 1 1 init']), 100)).toBeNull();
    expect(foregroundOf(table(['200 200 200 sleep']), 100)).toBeNull();
  });

  it('keeps spaces in an existing path and drops a login shell dash', () => {
    const path = '/Applications/My App.app/Contents/MacOS/My App';
    const app = table(['100 100 300 zsh', `300 300 300 ${path}`]);
    expect(foregroundOf(app, 100, (comm) => comm === path)).toBe('My App');
    expect(foregroundOf(table(['100 100 300 zsh', '300 300 300 -bash']), 100)).toBe('bash');
  });

  it('names a process title by its first word', () => {
    const exists = () => true;
    expect(foregroundOf(table(['100 100 300 zsh', '300 300 300 npm start']), 100, exists)).toBe('npm');
    expect(foregroundOf(table(['100 100 300 zsh', '300 300 300 node ./server/index.js']), 100, exists)).toBe('node');
    expect(foregroundOf(table(['100 100 300 zsh', '300 300 300 /usr/bin/node ./server/index.js']), 100, () => false)).toBe('node');
  });
});

describe('shareNext', () => {
  it('shares a run between what is asked for at once, and gives the next one to what comes during it', async () => {
    const runs: Array<{ resolve: (n: number) => void; reject: (error: Error) => void }> = [];
    const started = (count: number) => vi.waitFor(() => expect(runs).toHaveLength(count));
    const read = shareNext(() => new Promise<number>((resolve, reject) => runs.push({ resolve, reject })));
    const first = Promise.all([read(), Promise.resolve().then(read)]);
    await started(1);
    const second = Promise.all([read(), read()]);
    runs[0]!.resolve(1);
    expect(await first).toEqual([1, 1]);
    await started(2);
    const third = read();
    runs[1]!.reject(new Error('no'));
    await expect(second).rejects.toThrow('no');
    await started(3);
    runs[2]!.resolve(3);
    expect(await third).toBe(3);
    const fourth = read();
    await started(4);
    runs[3]!.resolve(4);
    expect(await fourth).toBe(4);
  });
});

describe('cachedReader', () => {
  it('reuses a read for the cache time, reads anew after it or a clear, and caches no failure', async () => {
    let t = 0;
    let reads = 0;
    let value: number | undefined = 1;
    const reader = cachedReader(async () => (reads++, value), 1000, () => t);
    expect(await reader.read()).toBe(1);
    value = 2;
    t = 999;
    expect(await reader.read()).toBe(1);
    expect(reads).toBe(1);
    t = 1000;
    expect(await reader.read()).toBe(2);
    value = 3;
    reader.clear();
    expect(await reader.read()).toBe(3);
    expect(reads).toBe(3);
    value = undefined;
    reader.clear();
    expect(await reader.read()).toBeUndefined();
    value = 4;
    expect(await reader.read()).toBe(4);
    expect(reads).toBe(5);
  });

  it('does not cache a read that was in flight when the cache was cleared', async () => {
    let release!: () => void;
    let reads = 0;
    const reader = cachedReader(async () => {
      reads++;
      if (reads === 1) await new Promise<void>((resolve) => (release = resolve));
      return reads;
    }, 1000);
    const first = reader.read();
    await Promise.resolve();
    reader.clear();
    release();
    expect(await first).toBe(1);
    expect(await reader.read()).toBe(2);
  });

  it('shares a read in flight, but a read after a clear starts a new one instead of joining it', async () => {
    const releases: Array<() => void> = [];
    let reads = 0;
    const reader = cachedReader(async () => {
      const n = ++reads;
      await new Promise<void>((resolve) => releases.push(resolve));
      return n;
    }, 1000);
    const a = reader.read();
    const b = reader.read();
    expect(reads).toBe(1);
    reader.clear();
    const c = reader.read();
    const d = reader.read();
    expect(reads).toBe(2);
    for (const release of releases) release();
    expect([await a, await b, await c, await d]).toEqual([1, 1, 2, 2]);
    // The read started after the clear fills the cache.
    expect(await reader.read()).toBe(2);
    expect(reads).toBe(2);
  });
});

describe('a program whose parent may be gone', () => {
  const HOST = 2 ** 30;
  const PROGRAM = HOST + 1;
  const JOB = HOST + 2;
  const T1 = 'Tue Oct 20 20:14:20 2026';
  const T2 = 'Wed Oct 21 08:00:00 2026';
  const running = [`${HOST} 1 ${HOST} ${T1}`, `${PROGRAM} ${HOST} ${PROGRAM} ${T1}`];
  let signals: Array<[number, unknown]>;
  let tree: typeof import('../../src/core/process-tree');

  beforeEach(async () => {
    Object.assign(ps, { rows: running, runs: 0 });
    signals = [];
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => (signals.push([pid, signal]), true));
    // With an empty cache.
    vi.resetModules();
    tree = await import('../../src/core/process-tree');
  });
  afterEach(() => vi.restoreAllMocks());

  const later = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

  it('gets a signal with everything it started, also when the parent died since', async () => {
    const program = new tree.ProcessTree(PROGRAM, { parent: HOST });
    await later();
    ps.rows = [`${PROGRAM} 1 ${PROGRAM} ${T1}`, `${JOB} ${PROGRAM} ${JOB} ${T2}`];
    expect(await program.signal('SIGHUP')).toBe(true);
    expect(signals).toEqual([[-PROGRAM, 'SIGHUP'], [-JOB, 'SIGHUP']]);
    // The job outlives it.
    ps.rows = [`${JOB} 1 ${JOB} ${T2}`];
    await program.signal('SIGKILL');
    expect(signals.slice(2)).toEqual([[-JOB, 'SIGKILL']]);
  });

  it('is not taken for another process that has its PID now', async () => {
    const program = new tree.ProcessTree(PROGRAM, { parent: HOST });
    await later();
    // It leads a group, or is in somebody else's.
    for (const group of [PROGRAM, JOB]) {
      ps.rows = [`${PROGRAM} 1 ${group} ${T2}`];
      expect(await program.signal('SIGKILL')).toBe(true);
    }
    expect(signals).toEqual([]);
  });

  it('gets nothing when nobody has seen it as a child of its parent', async () => {
    // It had ended when Mindal connected, and its PID was used again.
    ps.rows = [running[0]!, `${PROGRAM} 1 ${PROGRAM} ${T2}`];
    const program = new tree.ProcessTree(PROGRAM, { parent: HOST });
    expect(await program.signal('SIGHUP')).toBe(true);
    ps.rows = [];
    await program.signal('SIGKILL');
    expect(signals).toEqual([]);
  });

  it('gets nothing while the process table cannot be read, and is found when it can be again', async () => {
    ps.rows = null;
    const program = new tree.ProcessTree(PROGRAM, { parent: HOST });
    expect(await program.signal('SIGHUP')).toBe(false);
    // One read when it became known, without another try, and one for the signal.
    expect(ps.runs).toBe(2);
    ps.rows = running;
    expect(await program.signal('SIGHUP')).toBe(true);
    ps.rows = null;
    expect(await program.signal('SIGKILL')).toBe(false);
    expect(signals).toEqual([[-PROGRAM, 'SIGHUP']]);
  });

  it('is known by its parent while that is there, whatever start time is shown', async () => {
    const program = new tree.ProcessTree(PROGRAM, { parent: HOST });
    await later();
    // The clock was set: Linux counts the start time from it.
    ps.rows = [`${PROGRAM} ${HOST} ${PROGRAM} ${T2}`];
    await program.signal('SIGHUP');
    expect(signals).toEqual([[-PROGRAM, 'SIGHUP']]);
  });

  it('is known by a time at which it was there, and a later process with its PID gets nothing', async () => {
    ps.rows = [`${PROGRAM} 1 ${PROGRAM} ${T1}`, `${JOB} ${PROGRAM} ${JOB} ${T2}`];
    const at = Date.parse('2026-10-20T20:14:20.300Z');
    const program = new tree.ProcessTree(PROGRAM, { thereAt: at });
    expect(program.isKnown).toBe(false);
    expect([await program.signal('SIGHUP'), program.isKnown]).toEqual([true, true]);
    expect(signals).toEqual([[-PROGRAM, 'SIGHUP'], [-JOB, 'SIGHUP']]);
    // It ended, and its PID was used again.
    ps.rows = [`${PROGRAM} 1 ${PROGRAM} ${T2}`];
    await program.signal('SIGKILL');
    // The PID was used again before the first look, or the start cannot be read, or the table.
    for (const rows of [ps.rows, [`${PROGRAM} 1 ${PROGRAM} Tue 20. Okt 20:14:20 2026`], null]) {
      ps.rows = rows;
      const other = new tree.ProcessTree(PROGRAM, { thereAt: at });
      expect([await other.signal('SIGKILL'), other.isKnown]).toEqual([rows !== null, false]);
    }
    expect(signals).toHaveLength(2);
  });

  it('costs one read for many programs, and one more for those that started since', async () => {
    const programs = Array.from({ length: 20 }, (_, n) => `${PROGRAM + 2 * n} ${HOST + 2 * n} ${PROGRAM + 2 * n} ${T1}`);
    ps.rows = programs.slice(0, 10);
    for (let n = 0; n < 10; n++) {
      new tree.ProcessTree(PROGRAM + 2 * n, { parent: HOST + 2 * n });
      // One after another, and also at once.
      if (n % 2) await later();
    }
    expect(ps.runs).toBe(1);
    ps.rows = programs;
    const more = Array.from({ length: 10 }, (_, n) => new tree.ProcessTree(PROGRAM + 20 + 2 * n, { parent: HOST + 20 + 2 * n }));
    await later();
    expect(ps.runs).toBe(2);
    // They are known: their parents are not needed any more.
    ps.rows = programs.map((row) => row.replace(/^(\d+) \d+/, '$1 1'));
    await Promise.all(more.map((program) => program.signal('SIGHUP')));
    expect(ps.runs).toBe(3);
    expect(signals.map(([pid]) => -pid)).toEqual(more.map(({ pid }) => pid));
  });
});
