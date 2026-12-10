import { describe, expect, it } from 'vitest';
import {
  createProcessTableReader,
  parseProcessTableOutput,
  parsePsOutput,
  parseWindowsOutput,
  processTableCommand,
  type RunCommand,
} from '../../src/core/process-table';

describe('processTableCommand', () => {
  it('uses ps with full-width command lines on macOS and Linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(processTableCommand(platform)).toEqual({ file: 'ps', args: ['-A', '-ww', '-o', 'pid=,ppid=,args='] });
    }
  });

  it('uses PowerShell over Win32_Process on Windows', () => {
    const { file, args } = processTableCommand('win32');
    expect(file).toBe('powershell.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(args[3]).toContain('Get-CimInstance Win32_Process');
    expect(args[3]).toContain('`t');
  });
});

describe('parsePsOutput', () => {
  it('parses macOS ps output (right-aligned pids, full paths, spaces in arguments)', () => {
    const out = [
      '    1     0 /sbin/launchd',
      '  612     1 /Applications/Mindal.app/Contents/MacOS/Mindal',
      '70123   612 -zsh',
      '70456 70123 /Users/u/.local/share/claude/versions/2.1.341 attach 9cb27d19',
      '70500 70123 /bin/bash -c echo "a  b"',
      '',
    ].join('\n');
    expect(parsePsOutput(out)).toEqual([
      { pid: 1, ppid: 0, commandLine: '/sbin/launchd' },
      { pid: 612, ppid: 1, commandLine: '/Applications/Mindal.app/Contents/MacOS/Mindal' },
      { pid: 70123, ppid: 612, commandLine: '-zsh' },
      { pid: 70456, ppid: 70123, commandLine: '/Users/u/.local/share/claude/versions/2.1.341 attach 9cb27d19' },
      { pid: 70500, ppid: 70123, commandLine: '/bin/bash -c echo "a  b"' },
    ]);
  });

  it('parses Linux ps output (kernel threads in brackets, a row without arguments)', () => {
    const out = '      2       0 [kthreadd]\n   1500    1400 node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js attach 9cb27d19-0cfd\n   1600    1500\nnot a row\n';
    expect(parsePsOutput(out)).toEqual([
      { pid: 2, ppid: 0, commandLine: '[kthreadd]' },
      { pid: 1500, ppid: 1400, commandLine: 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js attach 9cb27d19-0cfd' },
      { pid: 1600, ppid: 1500, commandLine: '' },
    ]);
  });
});

describe('parseWindowsOutput', () => {
  it('parses pid<TAB>ppid<TAB>command line rows with CRLF, empty command lines and tabs inside', () => {
    const out = [
      '0\t0\t',
      '4\t0\t',
      '5120\t4800\t"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo',
      '6000\t5120\t"C:\\Users\\u\\.local\\bin\\claude.exe" attach 9cb27d19',
      '6100\t5120\tcmd /c echo a\tb',
      'garbage',
      'x\t1\ty',
      '',
    ].join('\r\n');
    expect(parseWindowsOutput(out)).toEqual([
      { pid: 0, ppid: 0, commandLine: '' },
      { pid: 4, ppid: 0, commandLine: '' },
      { pid: 5120, ppid: 4800, commandLine: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo' },
      { pid: 6000, ppid: 5120, commandLine: '"C:\\Users\\u\\.local\\bin\\claude.exe" attach 9cb27d19' },
      { pid: 6100, ppid: 5120, commandLine: 'cmd /c echo a\tb' },
    ]);
  });

  it('parseProcessTableOutput picks the parser by platform', () => {
    expect(parseProcessTableOutput('7\t1\tx.exe\r\n', 'win32')).toEqual([{ pid: 7, ppid: 1, commandLine: 'x.exe' }]);
    expect(parseProcessTableOutput(' 7 1 /bin/x\n', 'linux')).toEqual([{ pid: 7, ppid: 1, commandLine: '/bin/x' }]);
  });
});

describe('createProcessTableReader', () => {
  function fakeRun() {
    const calls: Array<{ file: string; args: string[]; resolve: (out: string) => void; reject: (e: Error) => void }> = [];
    const run: RunCommand = (file, args) =>
      new Promise((resolve, reject) => {
        calls.push({ file, args, resolve, reject });
      });
    return { run, calls };
  }

  it('shares one read in flight and reuses the table within the cache time', async () => {
    const { run, calls } = fakeRun();
    let time = 1000;
    const reader = createProcessTableReader({ platform: 'linux', run, now: () => time, cacheMs: 1000 });
    const a = reader.read();
    const b = reader.read();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe('ps');
    calls[0]!.resolve('10 1 /bin/sh\n');
    expect(await a).toEqual([{ pid: 10, ppid: 1, commandLine: '/bin/sh' }]);
    expect(await b).toBe(await a);
    time = 1999;
    expect(await reader.read()).toBe(await a);
    expect(calls).toHaveLength(1);
    time = 2000;
    const c = reader.read();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve('11 1 /bin/zsh\n');
    expect(await c).toEqual([{ pid: 11, ppid: 1, commandLine: '/bin/zsh' }]);
  });

  it('counts the cache time from when a slow read finished', async () => {
    const { run, calls } = fakeRun();
    let time = 0;
    const reader = createProcessTableReader({ platform: 'win32', run, now: () => time, cacheMs: 1000 });
    const a = reader.read();
    time = 1200; // the PowerShell read took longer than the cache time
    calls[0]!.resolve('5\t1\tx.exe\r\n');
    expect(await a).toEqual([{ pid: 5, ppid: 1, commandLine: 'x.exe' }]);
    time = 1300;
    expect(await reader.read()).toBe(await a);
    time = 2199;
    expect(await reader.read()).toBe(await a);
    expect(calls).toHaveLength(1);
    time = 2200;
    void reader.read();
    expect(calls).toHaveLength(2);
  });

  it('gives null when the read fails and caches the failure for the cache time', async () => {
    const { run, calls } = fakeRun();
    let time = 0;
    const reader = createProcessTableReader({ platform: 'win32', run, now: () => time, cacheMs: 1000 });
    const a = reader.read();
    expect(calls[0]!.file).toBe('powershell.exe');
    time = 500;
    calls[0]!.reject(new Error('timeout'));
    expect(await a).toBeNull();
    time = 1499;
    expect(await reader.read()).toBeNull();
    expect(calls).toHaveLength(1);
    time = 1500;
    const b = reader.read();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve('5\t1\tx.exe\r\n');
    expect(await b).toEqual([{ pid: 5, ppid: 1, commandLine: 'x.exe' }]);
  });

  it('readFresh takes only a read started within the fresh time, and concurrent ones share one run', async () => {
    const { run, calls } = fakeRun();
    let time = 0;
    const reader = createProcessTableReader({ platform: 'win32', run, now: () => time, cacheMs: 1000, freshMs: 200 });
    const a = reader.readFresh();
    const b = reader.readFresh();
    time = 150;
    const c = reader.readFresh();
    expect(calls).toHaveLength(1);
    // A read in flight that started too early: one new read is queued behind it, shared.
    time = 300;
    const d = reader.readFresh();
    const e = reader.readFresh();
    expect(calls).toHaveLength(1);
    calls[0]!.resolve('5\t1\told.exe\r\n');
    expect(await a).toEqual([{ pid: 5, ppid: 1, commandLine: 'old.exe' }]);
    expect(await b).toBe(await a);
    expect(await c).toBe(await a);
    await expect.poll(() => calls.length).toBe(2);
    time = 900;
    calls[1]!.resolve('6\t1\tnew.exe\r\n');
    expect(await d).toEqual([{ pid: 6, ppid: 1, commandLine: 'new.exe' }]);
    expect(await e).toBe(await d);
    // It fills the cache for `read`; a cached table counts as fresh only within the fresh time from its start.
    expect(await reader.read()).toBe(await d);
    time = 500;
    expect(await reader.readFresh()).toBe(await d);
    time = 501;
    const f = reader.readFresh();
    expect(calls).toHaveLength(3);
    calls[2]!.resolve('7\t1\tx.exe\r\n');
    expect(await f).toEqual([{ pid: 7, ppid: 1, commandLine: 'x.exe' }]);
  });

  it('a queued readFresh takes a read started after it (e.g. after clear) instead of starting another', async () => {
    const { run, calls } = fakeRun();
    let time = 0;
    const reader = createProcessTableReader({ platform: 'linux', run, now: () => time, freshMs: 200 });
    void reader.read();
    time = 500;
    const fresh = reader.readFresh(); // queued behind the read started at 0
    reader.clear();
    const after = reader.read(); // queued behind the stale read too
    expect(calls).toHaveLength(1);
    calls[0]!.resolve('1 0 old\n');
    await expect.poll(() => calls.length).toBe(2);
    calls[1]!.resolve('2 0 new\n');
    expect(await after).toEqual([{ pid: 2, ppid: 0, commandLine: 'new' }]);
    expect(await fresh).toBe(await after);
    expect(calls).toHaveLength(2);
  });

  it('reads after clears share one new read behind a stale one in flight', async () => {
    const { run, calls } = fakeRun();
    const reader = createProcessTableReader({ platform: 'linux', run, now: () => 0 });
    const a = reader.read();
    reader.clear();
    const b = reader.read();
    const c = reader.read();
    reader.clear();
    const d = reader.read();
    expect(calls).toHaveLength(1);
    calls[0]!.resolve('1 0 old\n');
    expect(await a).toEqual([{ pid: 1, ppid: 0, commandLine: 'old' }]);
    await expect.poll(() => calls.length).toBe(2);
    calls[1]!.resolve('2 0 new\n');
    expect(await b).toEqual([{ pid: 2, ppid: 0, commandLine: 'new' }]);
    expect(await c).toBe(await b);
    expect(await d).toBe(await b);
    expect(await reader.read()).toBe(await b);
    expect(calls).toHaveLength(2);
  });

  it('clear forgets a cached failure', async () => {
    const { run, calls } = fakeRun();
    const reader = createProcessTableReader({ platform: 'linux', run, now: () => 0 });
    const a = reader.read();
    calls[0]!.reject(new Error('ps failed'));
    expect(await a).toBeNull();
    reader.clear();
    void reader.read();
    expect(calls).toHaveLength(2);
  });

  it('clear forgets the cache, and a read started before it does not fill the cache', async () => {
    const { run, calls } = fakeRun();
    const reader = createProcessTableReader({ platform: 'darwin', run, now: () => 0 });
    const a = reader.read();
    reader.clear();
    const b = reader.read();
    expect(calls).toHaveLength(1);
    calls[0]!.resolve('1 0 old\n');
    expect(await a).toEqual([{ pid: 1, ppid: 0, commandLine: 'old' }]);
    await expect.poll(() => calls.length).toBe(2);
    calls[1]!.resolve('2 0 new\n');
    expect(await b).toEqual([{ pid: 2, ppid: 0, commandLine: 'new' }]);
    expect(await reader.read()).toEqual([{ pid: 2, ppid: 0, commandLine: 'new' }]);
    expect(calls).toHaveLength(2);
    reader.clear();
    void reader.read();
    expect(calls).toHaveLength(3);
  });
});
