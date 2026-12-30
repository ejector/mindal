// Which programs would be lost with a shell whose prompt is there (`src/core/shell-jobs.ts`).
import { describe, expect, it } from 'vitest';
import { execProgramOf, isWslShell, jobOf, parseJobTable, readWindowsJob, windowsJobOf } from '../../src/core/shell-jobs';

/** An idle zsh (100) on ttys001 of a host (99), and what the test adds: `pid ppid pgid tpgid tty stat comm`. */
const table = (...lines: string[]) => parseJobTable(['    1     0     1     0 ??       Ss   /sbin/launchd', '   99     1    99     0 ??       Ss   /d/mindal-host', '  100    99   100   100 ttys001  Ss+  -zsh', ...lines, ''].join('\n'));

describe('parseJobTable', () => {
  it('reads the columns, names with spaces, and processes without a terminal', () => {
    expect(table('  101   100   101   100 ttys001  TN   npm run dev', ' 7 1 7 -1 ? Zs a <defunct>', 'no row').slice(2)).toEqual([
      { pid: 100, ppid: 99, pgid: 100, tpgid: 100, tty: 'ttys001', isDefunct: false, comm: '-zsh' },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 100, tty: 'ttys001', isDefunct: false, comm: 'npm run dev' },
      { pid: 7, ppid: 1, pgid: 7, tpgid: -1, tty: '?', isDefunct: true, comm: 'a <defunct>' },
    ]);
  });
});

describe('jobOf', () => {
  it('finds nothing in an idle shell, nor for one that is gone', () => {
    expect(jobOf(table(), 100)).toBeNull();
    expect(jobOf(table('  201   200   201   201 ttys002  S+   vim'), 100)).toBeNull();
    expect(jobOf(table('  201   300   201   201 ttys002  S+   vim'), 300)).toBeNull();
  });

  it('names the program in the foreground before a job', () => {
    const rows = parseJobTable('100 99 100 102 t1 Ss -zsh\n101 100 101 102 t1 S make\n102 100 102 102 t1 S+ claude');
    expect(jobOf(rows, 100)).toBe('claude');
  });

  it('names a job in the background, a stopped one, and one that has left the terminal', () => {
    expect(jobOf(table('101 100 101 100 ttys001 S ./build.sh', '102 101 101 100 ttys001 S sleep'), 100)).toBe('build.sh');
    expect(jobOf(table('101 100 101 100 ttys001 T vim'), 100)).toBe('vim');
    expect(jobOf(table('101 100 101 0 ?? Ss node server.js'), 100)).toBe('node');
    // A copy of the shell on its terminal: `(…) &`, a function in the background.
    expect(jobOf(table('101 100 101 100 ttys001 S -zsh', '102 101 101 100 ttys001 S sleep'), 100)).toBe('zsh');
    expect(jobOf(table('101 100 101 100 ttys001 S -zsh'), 100)).toBe('zsh');
  });

  it('does not count a process that has ended', () => {
    expect(jobOf(table('101 100 101 100 ttys001 Z (make)'), 100)).toBeNull();
  });

  it('does not count what a prompt keeps beside the shell', () => {
    // powerlevel10k's daemon under the shell that started it, also as Linux cuts the name.
    for (const name of ['/home/u/.cache/gitstatus/gitstatusd-darwin-arm64', 'gitstatusd-linu']) {
      expect(jobOf(table('101 100 101 0 ?? S zsh', `102 101 101 0 ?? S ${name}`), 100)).toBeNull();
      expect(jobOf(table(`102 100 102 0 ?? S ${name}`), 100)).toBeNull();
    }
    // zsh's zpty: a copy of the shell on a terminal of its own.
    expect(jobOf(table('101 100 101 101 ttys009 Ss+ -zsh'), 100)).toBeNull();
    // But what runs beside or in them.
    expect(jobOf(table('101 100 101 101 ttys009 Ss+ -zsh', '103 100 103 100 ttys001 S make'), 100)).toBe('make');
    expect(jobOf(table('101 100 101 101 ttys009 Ss+ -zsh', '103 101 101 101 ttys009 S make'), 100)).toBe('zsh');
    expect(jobOf(table('101 100 101 0 ?? S zsh', '102 101 101 0 ?? S gitstatusd', '103 101 101 0 ?? S make'), 100)).toBe('zsh');
  });
});

describe('execProgramOf', () => {
  /** The process of an exec session (100) under its host, and what the test adds. */
  const exec = (comm: string, ...lines: string[]) => parseJobTable([' 99 1 99 0 ?? Ss /d/mindal-host', `100 99 100 100 ttys001 Ss+ ${comm}`, ...lines].join('\n'));

  it('names what the line runs now, through the shells between', () => {
    expect(execProgramOf(exec('/bin/sh', '101 100 100 100 ttys001 S+ node server.js', '102 101 100 100 ttys001 S+ esbuild'), 100)).toBe('node');
    expect(execProgramOf(exec('sh', '101 100 100 100 ttys001 S+ /bin/bash', '102 101 100 100 ttys001 S+ make'), 100)).toBe('make');
    // The shell became the program.
    expect(execProgramOf(exec('node', '101 100 100 100 ttys001 S+ esbuild'), 100)).toBe('node');
    expect(execProgramOf(exec('sh', '101 100 100 100 ttys001 S+ /bin/zsh'), 100)).toBe('zsh');
  });

  it('knows no name when only the shell itself works, or the process is gone', () => {
    expect(execProgramOf(exec('/bin/sh'), 100)).toBeNull();
    expect(execProgramOf(exec('/bin/sh', '101 100 100 100 ttys001 Z (make)'), 100)).toBeNull();
    expect(execProgramOf(exec('/bin/sh'), 200)).toBeNull();
  });
});

describe('windowsJobOf', () => {
  const lines = (...rows: Array<[number, number, string]>): string => rows.map((row) => `${row.join('\t')}\t134000000000000000\r\n`).join('');

  it('names the first program besides the shell, without what belongs to consoles and prompts', () => {
    expect(windowsJobOf('', 100, 'C:\\pwsh.exe')).toBeNull();
    expect(windowsJobOf(lines([101, 100, 'conhost.exe'], [102, 100, 'oh-my-posh.exe']), 100, null)).toBeNull();
    expect(windowsJobOf(lines([101, 100, 'conhost.exe'], [102, 100, 'PING.EXE'], [103, 1, 'node.exe']), 100, 'C:\\Windows\\System32\\cmd.exe')).toBe('PING');
  });

  it("takes Git's bash.exe and the shell that it starts for one", () => {
    const starter = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const real = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';
    expect(windowsJobOf(lines([101, 100, 'bash.exe']), 100, starter)).toBeNull();
    expect(windowsJobOf(lines([101, 100, 'bash.exe'], [102, 101, 'bash.exe']), 100, starter)).toBe('bash');
    expect(windowsJobOf(lines([101, 100, 'bash.exe']), 100, real)).toBe('bash');
  });

  it('names what runs under a copy of the shell, which is there for its jobs', () => {
    expect(windowsJobOf(lines([101, 100, 'bash.exe'], [102, 101, 'node.exe']), 100, 'C:\\Program Files\\Git\\usr\\bin\\bash.exe')).toBe('node');
    expect(windowsJobOf(lines([101, 100, 'pwsh.exe'], [102, 101, 'node.exe']), 100, 'C:\\pwsh.exe')).toBe('node');
    expect(windowsJobOf(lines([101, 100, 'pwsh.exe']), 100, 'C:\\pwsh.exe')).toBe('pwsh');
  });

  it('cannot tell what runs in WSL, nor without an answer', async () => {
    for (const shell of ['C:\\Windows\\System32\\wsl.exe', 'wsl', 'C:\\Windows\\System32\\bash.exe']) {
      expect(isWslShell(shell)).toBe(true);
      expect(await readWindowsJob(process.execPath, 100, shell)).toBeUndefined();
    }
    for (const shell of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\pwsh.exe']) expect(isWslShell(shell)).toBe(false);
    expect(await readWindowsJob('/nonexistent/mindal-host', 100, null)).toBeUndefined();
  });
});
