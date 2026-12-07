import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  defaultShell,
  execPlan,
  findExecutable,
  parseShellOverride,
  pathKey,
  resolveShell,
  shQuote,
  splitCommandLine,
  splitShellWords,
} from '../../src/core/shell';

describe('splitCommandLine', () => {
  it('splits on whitespace and honours quotes', () => {
    expect(splitCommandLine(`sh -c 'exit 3'`)).toEqual(['sh', '-c', 'exit 3']);
    expect(splitCommandLine(`  a "b c"d  'e'  `)).toEqual(['a', 'b cd', 'e']);
    expect(splitCommandLine('')).toEqual([]);
  });
});

describe('parseShellOverride', () => {
  it('takes a command line as program and exact arguments', () => {
    expect(parseShellOverride('/bin/bash --noprofile --norc')).toEqual({ file: '/bin/bash', args: ['--noprofile', '--norc'] });
    expect(parseShellOverride('/bin/bash')).toEqual({ file: '/bin/bash', args: [] });
  });

  it('copies a spec and rejects an empty override', () => {
    const spec = { file: 'zsh', args: ['-f'] };
    const parsed = parseShellOverride(spec);
    expect(parsed).toEqual(spec);
    expect(parsed.args).not.toBe(spec.args);
    expect(() => parseShellOverride('  ')).toThrow();
  });
});

describe('defaultShell', () => {
  it('uses $SHELL as a login shell on macOS and Linux', () => {
    expect(defaultShell({ platform: 'darwin', env: { SHELL: '/bin/zsh' } })).toEqual({ file: '/bin/zsh', args: ['-l'] });
    expect(defaultShell({ platform: 'linux', env: { SHELL: '/usr/bin/fish' } })).toEqual({ file: '/usr/bin/fish', args: ['-l'] });
  });

  it('falls back to the account shell without $SHELL', () => {
    const spec = defaultShell({ platform: 'linux', env: {} });
    expect(spec.file).toBeTruthy();
    expect(spec.args).toEqual(['-l']);
  });

  it('prefers pwsh on Windows, else Windows PowerShell', () => {
    const withPwsh = defaultShell({ platform: 'win32', env: {}, findExecutable: (n) => (n === 'pwsh' ? 'C:\\pwsh\\pwsh.exe' : null) });
    expect(withPwsh).toEqual({ file: 'C:\\pwsh\\pwsh.exe', args: ['-NoLogo'] });
    const without = defaultShell({ platform: 'win32', env: { SystemRoot: 'D:\\Win' }, findExecutable: () => null });
    expect(without.file).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('resolveShell uses the override as is', () => {
    expect(resolveShell('/bin/sh -i')).toEqual({ file: '/bin/sh', args: ['-i'] });
    expect(resolveShell(undefined, { platform: 'darwin', env: { SHELL: '/bin/bash' } })).toEqual({ file: '/bin/bash', args: ['-l'] });
  });
});

describe('findExecutable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindal-shell-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('finds executables on PATH and skips non-executable files and folders', () => {
    if (process.platform === 'win32') return;
    writeFileSync(join(dir, 'tool'), '#!/bin/sh\n');
    chmodSync(join(dir, 'tool'), 0o755);
    writeFileSync(join(dir, 'plain'), '');
    mkdirSync(join(dir, 'folder'));
    const env = { PATH: `/nonexistent:${dir}` };
    expect(findExecutable('tool', env)).toBe(join(dir, 'tool'));
    expect(findExecutable('plain', env)).toBeNull();
    expect(findExecutable('folder', env)).toBeNull();
    expect(findExecutable('missing', env)).toBeNull();
  });
});

describe('pathKey', () => {
  it('is PATH on POSIX and the existing spelling on Windows', () => {
    expect(pathKey({ Path: 'x' }, 'darwin')).toBe('PATH');
    expect(pathKey({ Path: 'x' }, 'win32')).toBe('Path');
    expect(pathKey({}, 'win32')).toBe('Path');
  });
});

describe('splitShellWords', () => {
  it('reads quotes and backslash escapes as sh does on macOS/Linux', () => {
    expect(splitShellWords(`sh -c 'exit 3'`, 'linux')).toEqual(['sh', '-c', 'exit 3']);
    expect(splitShellWords(`  a "b c"d  'e'  ''`, 'linux')).toEqual(['a', 'b cd', 'e', '']);
    expect(splitShellWords('my\\ tool --flag', 'linux')).toEqual(['my tool', '--flag']);
    expect(splitShellWords(`'a\\b' "c\\d\\$e\\"f\\\\" g\\h`, 'darwin')).toEqual(['a\\b', 'c\\d$e"f\\', 'gh']);
    expect(splitShellWords('a\\\nb "c\\\nd" e\\', 'linux')).toEqual(['ab', 'cd', 'e\\']);
    expect(splitShellWords('', 'linux')).toEqual([]);
  });

  it('keeps backslashes on Windows', () => {
    expect(splitShellWords('C:\\tools\\pwsh.exe "a b"', 'win32')).toEqual(['C:\\tools\\pwsh.exe', 'a b']);
  });
});

describe('execPlan', () => {
  it('checks the program and execs a simple command', () => {
    const plan = execPlan(`sh -c 'exit 3'`, 'darwin');
    expect(plan.program).toBe('sh');
    expect(plan.file).toBe('/bin/sh');
    const script = (plan.args as string[])[1]!;
    expect(plan.args[0]).toBe('-c');
    expect(script).toContain(`command -v 'sh'`);
    expect(script).toContain(`'mindal: command not found: sh'`);
    expect(script).toContain('exit 127');
    expect(script.endsWith(`exec sh -c 'exit 3'`)).toBe(true);
  });

  it('does not exec compound commands or commands with leading assignments', () => {
    const compound = execPlan('make && make test', 'linux');
    expect(compound.program).toBeNull();
    expect((compound.args as string[])[1]).toBe('make && make test');
    const assigned = execPlan('FOO=1 node app.js', 'linux');
    expect(assigned.program).toBe('node');
    expect((assigned.args as string[])[1]!.endsWith('\nFOO=1 node app.js')).toBe(true);
    expect(execPlan('if true; then echo; fi', 'linux').program).toBeNull();
  });

  it('ignores operators inside quotes', () => {
    const plan = execPlan(`echo 'a; b | c'`, 'linux');
    expect(plan.program).toBe('echo');
    expect((plan.args as string[])[1]!.endsWith(`exec echo 'a; b | c'`)).toBe(true);
  });

  it('checks a program with backslash escapes by its unescaped name', () => {
    const plan = execPlan('my\\ tool --flag', 'linux');
    expect(plan.program).toBe('my tool');
    const script = (plan.args as string[])[1]!;
    expect(script).toContain(`command -v 'my tool'`);
    expect(script.endsWith('exec my\\ tool --flag')).toBe(true);
    expect(execPlan(`'/opt/My\\ App/bin/run'`, 'darwin').program).toBe('/opt/My\\ App/bin/run');
    expect(execPlan('/opt/My\\ App/bin/run', 'darwin').program).toBe('/opt/My App/bin/run');
  });

  it('skips the check for programs with expansions', () => {
    expect(execPlan('$EDITOR file', 'linux').program).toBeNull();
  });

  it('uses cmd.exe with a raw command line on Windows', () => {
    const plan = execPlan('node app.js', 'win32', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' });
    expect(plan).toEqual({ file: 'C:\\Windows\\system32\\cmd.exe', args: '/d /s /c "node app.js"', program: 'node' });
  });

  it('shQuote quotes single quotes', () => {
    expect(shQuote(`it's`)).toBe(`'it'\\''s'`);
  });
});
