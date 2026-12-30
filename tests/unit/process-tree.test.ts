// The pure part of the foreground check: which program runs in front of a shell, from `ps` rows.
import { describe, expect, it } from 'vitest';
import { cachedReader, foregroundOf, parseForegroundTable } from '../../src/core/process-tree';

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
