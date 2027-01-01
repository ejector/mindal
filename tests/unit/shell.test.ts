import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  choiceSearchesPath,
  defaultShell,
  defaultShellChoice,
  execPlan,
  namesItsProgram,
  findExecutable,
  isMissingOnWindows,
  gitBashPath,
  parseShellOverride,
  pathKey,
  runningShellKind,
  resolveShellChoice,
  SHELL_CHOICES,
  type ShellChoiceLookup,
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

  it('defaultShellChoice uses the override as is, else the default shell', () => {
    expect(defaultShellChoice({ override: { file: '/bin/sh', args: ['-i'] } })).toEqual({ file: '/bin/sh', args: ['-i'] });
    expect(defaultShellChoice({ platform: 'darwin', env: { SHELL: '/bin/bash' } })).toEqual({ file: '/bin/bash', args: ['-l'] });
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

  it('skips relative PATH entries when absoluteOnly; resolveShellChoice always does', () => {
    if (process.platform === 'win32') return;
    mkdirSync(join(dir, 'rel'), { recursive: true });
    writeFileSync(join(dir, 'rel', 'relsh'), '#!/bin/sh\n');
    chmodSync(join(dir, 'rel', 'relsh'), 0o755);
    // A relative entry naming that folder from the test's working folder.
    const rel = relative(process.cwd(), join(dir, 'rel'));
    const env = { PATH: `${rel}:/nonexistent` };
    expect(findExecutable('relsh', env)).toBe(join(rel, 'relsh'));
    expect(findExecutable('relsh', env, process.platform, true)).toBeNull();
    expect(resolveShellChoice('relsh', { platform: process.platform, env, loginEnv: { PATH: rel } })).toBeNull();
    expect(resolveShellChoice('relsh', { platform: process.platform, env: { PATH: `${rel}:${join(dir, 'rel')}` } })).toEqual({
      file: join(dir, 'rel', 'relsh'),
      args: ['-l'],
    });
  });
});

describe('resolveShellChoice', () => {
  /** A fake lookup: `paths` maps a PATH value to the programs found on it; `files` exist. */
  function fake(options: {
    platform: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    loginEnv?: Record<string, string | undefined> | null;
    paths?: Record<string, Record<string, string>>;
    files?: string[];
    override?: { file: string; args: string[] };
  }): ShellChoiceLookup {
    const files = new Set(options.files ?? []);
    return {
      platform: options.platform,
      env: options.env ?? {},
      loginEnv: options.loginEnv,
      override: options.override,
      findExecutable: (name, env) => options.paths?.[env.PATH ?? env.Path ?? '']?.[name] ?? null,
      isFile: (path) => files.has(path),
    };
  }

  it('lists the named choices', () => {
    expect([...SHELL_CHOICES]).toEqual(['default', 'pwsh', 'powershell', 'cmd', 'git-bash', 'wsl']);
  });

  it('default: the default shell, or the override when given', () => {
    expect(resolveShellChoice('default', fake({ platform: 'darwin', env: { SHELL: '/bin/zsh' } }))).toEqual({ file: '/bin/zsh', args: ['-l'] });
    expect(resolveShellChoice(' default ', fake({ platform: 'linux', env: { SHELL: '/bin/zsh' }, override: { file: '/bin/bash', args: ['--norc'] } }))).toEqual({
      file: '/bin/bash',
      args: ['--norc'],
    });
    const win = { platform: 'win32' as const, env: { Path: 'P', SystemRoot: 'C:\\Windows' } };
    expect(resolveShellChoice('default', fake({ ...win, paths: { P: { pwsh: 'C:\\PS\\pwsh.exe' } } }))).toEqual({ file: 'C:\\PS\\pwsh.exe', args: ['-NoLogo'] });
    expect(resolveShellChoice('default', fake(win))).toEqual({ file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoLogo'] });
  });

  it('the override stands for default only', () => {
    const lookup = fake({ platform: 'darwin', env: { PATH: 'A' }, paths: { A: { fish: '/a/fish' } }, override: { file: '/bin/bash', args: [] } });
    expect(resolveShellChoice('fish', lookup)).toEqual({ file: '/a/fish', args: ['-l'] });
  });

  it('pwsh: on the PATH (macOS/Linux: the login PATH first, a login shell), with -NoLogo; null when not installed', () => {
    const paths = { LOGIN: { pwsh: '/opt/homebrew/bin/pwsh' }, APP: { pwsh: '/usr/local/bin/pwsh' } };
    expect(resolveShellChoice('pwsh', fake({ platform: 'darwin', env: { PATH: 'APP' }, loginEnv: { PATH: 'LOGIN' }, paths }))).toEqual({ file: '/opt/homebrew/bin/pwsh', args: ['-l', '-NoLogo'] });
    expect(resolveShellChoice('pwsh', fake({ platform: 'linux', env: { PATH: 'APP' }, paths }))).toEqual({ file: '/usr/local/bin/pwsh', args: ['-l', '-NoLogo'] });
    expect(resolveShellChoice('pwsh', fake({ platform: 'linux', env: { PATH: 'NONE' }, loginEnv: { PATH: 'NONE' }, paths }))).toBeNull();
    const win = fake({ platform: 'win32', env: { Path: 'W' }, paths: { W: { pwsh: 'C:\\PS\\7\\pwsh.exe' } } });
    expect(resolveShellChoice('pwsh', win)).toEqual({ file: 'C:\\PS\\7\\pwsh.exe', args: ['-NoLogo'] });
  });

  it('powershell, cmd, wsl: the Windows programs; null when missing or off Windows', () => {
    const env = { SystemRoot: 'D:\\Win', ComSpec: 'D:\\Win\\System32\\cmd.exe' };
    const files = ['D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'D:\\Win\\System32\\cmd.exe', 'D:\\Win\\System32\\wsl.exe'];
    const win = fake({ platform: 'win32', env, files });
    expect(resolveShellChoice('powershell', win)).toEqual({ file: files[0], args: ['-NoLogo'] });
    expect(resolveShellChoice('cmd', win)).toEqual({ file: files[1], args: [] });
    expect(resolveShellChoice('wsl', win)).toEqual({ file: files[2], args: [] });
    // Without ComSpec, cmd.exe of the system folder.
    expect(resolveShellChoice('cmd', fake({ platform: 'win32', env: { SystemRoot: 'D:\\Win' }, files }))).toEqual({ file: files[1], args: [] });
    // A ComSpec naming a missing file: cmd.exe of the system folder too.
    expect(resolveShellChoice('cmd', fake({ platform: 'win32', env: { SystemRoot: 'D:\\Win', ComSpec: 'X:\\gone\\cmd.exe' }, files }))).toEqual({ file: files[1], args: [] });
    const empty = fake({ platform: 'win32', env });
    for (const choice of ['powershell', 'cmd', 'wsl', 'git-bash']) {
      expect(resolveShellChoice(choice, empty), choice).toBeNull();
      expect(resolveShellChoice(choice, fake({ platform: 'darwin', env: { PATH: 'X' }, paths: { X: { [choice]: `/x/${choice}` } }, files: [`/x/${choice}`] })), choice).toBeNull();
    }
  });

  it('git-bash: the first Git install found, as VS Code looks; never a bare bash on the PATH', () => {
    const env = {
      ProgramW6432: 'C:\\Program Files',
      ProgramFiles: 'C:\\PF',
      'ProgramFiles(x86)': 'C:\\PF86',
      LocalAppData: 'C:\\Users\\u\\AppData\\Local',
      Path: 'P',
    };
    const order = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\PF\\Git\\bin\\bash.exe',
      'C:\\PF86\\Git\\bin\\bash.exe',
      'C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
    ];
    for (let i = 0; i < order.length; i++) {
      const found = resolveShellChoice('git-bash', fake({ platform: 'win32', env, files: order.slice(i) }));
      expect(found).toEqual({ file: order[i], args: ['--login', '-i'] });
    }
    // Next to git.exe on the PATH: Git\cmd\git.exe, or Git\mingw64\bin\git.exe.
    const cmdGit = fake({ platform: 'win32', env: { Path: 'P' }, paths: { P: { git: 'E:\\Tools\\Git\\cmd\\git.exe', bash: 'C:\\Windows\\System32\\bash.exe' } }, files: ['E:\\Tools\\Git\\bin\\bash.exe', 'C:\\Windows\\System32\\bash.exe'] });
    expect(resolveShellChoice('git-bash', cmdGit)).toEqual({ file: 'E:\\Tools\\Git\\bin\\bash.exe', args: ['--login', '-i'] });
    const find = (n: string) => (n === 'git' ? 'E:\\Git\\mingw64\\bin\\git.exe' : null);
    expect(gitBashPath({}, find, (p) => p === 'E:\\Git\\bin\\bash.exe')).toBe('E:\\Git\\bin\\bash.exe');
    // Two folders up only from mingw64\bin (or mingw32\bin): never Tools\bin or a scoop user's bin.
    const tried: string[] = [];
    const record = (p: string): boolean => {
      tried.push(p);
      return false;
    };
    expect(gitBashPath({}, () => 'E:\\Tools\\Git\\cmd\\git.exe', record)).toBeNull();
    expect(gitBashPath({}, () => 'C:\\Users\\u\\scoop\\shims\\git.exe', record)).toBeNull();
    expect(gitBashPath({}, () => 'E:\\Git\\mingw32\\bin\\git.exe', record)).toBeNull();
    expect(tried).toEqual(['E:\\Tools\\Git\\bin\\bash.exe', 'C:\\Users\\u\\scoop\\bin\\bash.exe', 'E:\\Git\\mingw32\\bin\\bash.exe', 'E:\\Git\\bin\\bash.exe']);
    // A bare bash (WSL's launcher) is never taken.
    const onlyBash = fake({ platform: 'win32', env: { Path: 'P' }, paths: { P: { bash: 'C:\\Windows\\System32\\bash.exe' } }, files: ['C:\\Windows\\System32\\bash.exe'] });
    expect(resolveShellChoice('git-bash', onlyBash)).toBeNull();
  });

  it('a path: started as a login shell without arguments on macOS/Linux, arguments as given', () => {
    const lookup = fake({ platform: 'darwin', files: ['/bin/zsh', '/bin/bash', '/bin/sh'] });
    expect(resolveShellChoice('/bin/zsh', lookup)).toEqual({ file: '/bin/zsh', args: ['-l'] });
    expect(resolveShellChoice('  /bin/sh  ', lookup)).toEqual({ file: '/bin/sh', args: ['-l'] });
    expect(resolveShellChoice('/bin/bash --noprofile --norc', lookup)).toEqual({ file: '/bin/bash', args: ['--noprofile', '--norc'] });
    expect(resolveShellChoice(`/bin/bash -c 'echo hi; exec sh'`, lookup)).toEqual({ file: '/bin/bash', args: ['-c', 'echo hi; exec sh'] });
  });

  it('a path with spaces: quoted, or given alone as the whole value', () => {
    const file = '/Applications/My Shells/fish';
    const lookup = fake({ platform: 'darwin', files: [file] });
    expect(resolveShellChoice(file, lookup)).toEqual({ file, args: ['-l'] });
    expect(resolveShellChoice(`"${file}" -i`, lookup)).toEqual({ file, args: ['-i'] });
    expect(resolveShellChoice(`'${file}'`, lookup)).toEqual({ file, args: ['-l'] });
    const win = fake({ platform: 'win32', files: ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\Program Files\\Git\\bin\\bash.exe'] });
    expect(resolveShellChoice('C:\\Program Files\\PowerShell\\7\\pwsh.exe', win)).toEqual({ file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'] });
    expect(resolveShellChoice('C:\\Program Files\\Git\\bin\\bash.exe', win)).toEqual({ file: 'C:\\Program Files\\Git\\bin\\bash.exe', args: [] });
    expect(resolveShellChoice('"C:\\Program Files\\Git\\bin\\bash.exe" --login -i', win)).toEqual({ file: 'C:\\Program Files\\Git\\bin\\bash.exe', args: ['--login', '-i'] });
  });

  it('a bare name: the login PATH first, then the app PATH, resolved to its full path', () => {
    const paths = { LOGIN: { fish: '/opt/homebrew/bin/fish' }, APP: { fish: '/usr/bin/fish', zsh: '/bin/zsh' } };
    const lookup = fake({ platform: 'darwin', env: { PATH: 'APP' }, loginEnv: { PATH: 'LOGIN' }, paths });
    expect(resolveShellChoice('fish', lookup)).toEqual({ file: '/opt/homebrew/bin/fish', args: ['-l'] });
    expect(resolveShellChoice('zsh -i', lookup)).toEqual({ file: '/bin/zsh', args: ['-i'] });
    // Windows: the app PATH only; a PowerShell gets -NoLogo, other programs nothing.
    const win = fake({ platform: 'win32', env: { Path: 'APP' }, loginEnv: { PATH: 'LOGIN' }, paths: { LOGIN: { nu: 'L:\\nu.exe' }, APP: { nu: 'C:\\nu\\nu.exe', powershell: 'C:\\WPS\\powershell.exe' } } });
    expect(resolveShellChoice('nu', win)).toEqual({ file: 'C:\\nu\\nu.exe', args: [] });
    expect(resolveShellChoice('C:\\WPS\\powershell.exe', fake({ platform: 'win32', files: ['C:\\WPS\\powershell.exe'] }))).toEqual({ file: 'C:\\WPS\\powershell.exe', args: ['-NoLogo'] });
  });

  it('null when the program cannot be found', () => {
    const lookup = fake({ platform: 'linux', env: { PATH: 'APP' }, loginEnv: { PATH: 'LOGIN' }, files: ['/bin/zsh'] });
    expect(resolveShellChoice('/missing/zsh', lookup)).toBeNull();
    expect(resolveShellChoice('nosuchshell', lookup)).toBeNull();
    expect(resolveShellChoice('bin/zsh', lookup)).toBeNull(); // a relative path
    expect(resolveShellChoice('', lookup)).toBeNull();
    expect(resolveShellChoice('   ', lookup)).toBeNull();
    expect(resolveShellChoice('C:\\Git\\bin\\bash.exe', fake({ platform: 'win32' }))).toBeNull();
  });

  it('checks real files by default', () => {
    if (process.platform === 'win32') return;
    expect(resolveShellChoice('/bin/sh', { platform: process.platform, env: {} })).toEqual({ file: '/bin/sh', args: ['-l'] });
    expect(resolveShellChoice('/bin', { platform: process.platform, env: {} })).toBeNull();
    expect(resolveShellChoice('sh', { platform: process.platform, env: { PATH: '/nonexistent:/bin' } })).toEqual({ file: '/bin/sh', args: ['-l'] });
  });
});

describe('choiceSearchesPath', () => {
  const files = new Set(['/opt/my shells/zsh', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe']);
  const isFile = (path: string) => files.has(path);

  it('is true for pwsh and a bare program name, with or without arguments', () => {
    for (const value of ['pwsh', ' fish ', 'zsh -i', '"nu" --login']) expect(choiceSearchesPath(value, 'linux', isFile)).toBe(true);
    expect(choiceSearchesPath('pwsh', 'win32', isFile)).toBe(true);
    expect(choiceSearchesPath('bash.exe', 'win32', isFile)).toBe(true);
  });

  it('is false for the other named choices, a path and a whole value naming a file', () => {
    for (const value of ['default', 'cmd', 'git-bash', 'wsl', 'powershell', '/bin/zsh -l', './zsh', '/opt/my shells/zsh', '']) {
      expect(choiceSearchesPath(value, 'linux', isFile)).toBe(false);
    }
    expect(choiceSearchesPath('C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'win32', isFile)).toBe(false);
    expect(choiceSearchesPath('"C:\\Tools\\nu.exe" -l', 'win32', isFile)).toBe(false);
  });
});

describe('runningShellKind', () => {
  it("is the shell's kind, null for WSL's bash.exe on Windows", () => {
    expect(runningShellKind('/bin/zsh', 'darwin')).toBe('zsh');
    expect(runningShellKind('/bin/sh', 'linux')).toBeNull();
    expect(runningShellKind('C:\\Program Files\\Git\\bin\\bash.exe', 'win32')).toBe('bash');
    expect(runningShellKind('C:\\Windows\\System32\\bash.exe', 'win32')).toBeNull();
    expect(runningShellKind('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'win32')).toBe('pwsh');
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

describe('isMissingOnWindows', () => {
  const missing = (command: string): boolean => isMissingOnWindows(command, 'C:\\work', { Path: 'C:\\nowhere;C:\\tools' });

  it('is true for a line that names one program which is neither in the folder nor on the PATH', () => {
    for (const command of ['nosuch', 'nosuch.exe --flag', '"no such" x', 'sub\\nosuch', 'C:\\nowhere\\nosuch.exe', 'directory', 'dir-size']) {
      expect([command, missing(command)]).toEqual([command, true]);
    }
  });

  it('is false where the line does not simply name a program', () => {
    for (const command of ['exit 3', 'EXIT/b 3', 'dir nosuch', 'cd..', 'echo.', 'start x', 'nosuch && x', 'if 1==1 nosuch', '%nosuch%', 'nosuch>out', '@nosuch', '',
      'ipconfig/all', 'findstr/c:foo x.txt', 'cmd/c exit 3']) {
      expect([command, missing(command)]).toEqual([command, false]);
    }
  });

  it('is false for a file that may be there, though it cannot be looked at (an alias of the Microsoft Store)', () => {
    const failing = (code: string) => (path: string): never => {
      throw Object.assign(new Error(code), { code: path === 'C:\\tools\\python.EXE' ? code : 'ENOENT' });
    };
    const missingWith = (code: string): boolean => isMissingOnWindows('python test.py', 'C:\\work', { Path: 'C:\\nowhere;C:\\tools' }, failing(code));
    expect(missingWith('EACCES')).toBe(false);
    expect(missingWith('ENOTDIR')).toBe(true);
  });

  it('looks into the relative and the quoted folders of the PATH, and is false for an entry that cannot be told', () => {
    const stat = (path: string): { isFile(): boolean } => {
      if (['C:\\work\\bin\\foo.EXE', 'C:\\my tools\\bar.EXE', 'C:\\root\\baz.EXE'].includes(path)) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const missingOn = (name: string, Path: string): boolean => isMissingOnWindows(`${name} x`, 'C:\\work', { Path }, stat);
    for (const path of ['.\\bin', 'bin', '"bin"', 'C:\\nowhere;.\\bin\\']) expect([path, missingOn('foo', path), missingOn('bar', path)]).toEqual([path, false, true]);
    for (const path of ['"C:\\my tools"', 'C:\\"my tools"', 'C:\\nowhere;"C:\\my tools\\"']) expect([path, missingOn('bar', path), missingOn('foo', path)]).toEqual([path, false, true]);
    expect(missingOn('baz', '\\root')).toBe(false);
    for (const path of ['"C:\\a;b"', 'D:bin', '"D:bin"', 'D:']) expect([path, missingOn('nosuch', path)]).toEqual([path, false]);
  });

  it.runIf(process.platform === 'win32')('finds a program in the folder, on the PATH and by its path, with the extensions of PATHEXT', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mindal-missing-'));
    writeFileSync(join(dir, 'tool.cmd'), '');
    const empty = { Path: 'C:\\nowhere' };
    expect(isMissingOnWindows('tool', dir, empty)).toBe(false);
    expect(isMissingOnWindows('.\\tool x', dir, empty)).toBe(false);
    expect(isMissingOnWindows(`"${join(dir, 'tool')}"`, 'C:\\', empty)).toBe(false);
    expect(isMissingOnWindows('tool', 'C:\\', { Path: `C:\\nowhere;${dir}` })).toBe(false);
    expect(isMissingOnWindows('tool', 'C:\\', empty)).toBe(true);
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

  it('leaves exec out for a command of sh itself, and checks it all the same', () => {
    for (const line of ['exit 7', `eval "exit 6"`, 'exec lazygit', 'export A=1', '. ./env.sh', ': x', 'command -v node']) {
      const { args, program } = execPlan(line, 'linux');
      expect(program, line).toBe(line.split(' ')[0]);
      expect((args as string[])[1]!.split('\n').slice(1), line).toEqual([line]);
    }
    for (const line of ['echo x', 'exitcode 7', './exit 7']) expect((execPlan(line, 'linux').args as string[])[1]!.split('\n')[1], line).toBe(`exec ${line}`);
    expect(execPlan('exit 7', 'win32').args).toBe('/d /s /c "exit 7"');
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

  it('tells whether a line names the program that it runs', () => {
    for (const line of ['npm run dev', 'FOO=1 /usr/bin/node x', `sh -c 'cd x && y'`]) expect(namesItsProgram(line, 'linux'), line).toBe(true);
    for (const line of ['cd /tmp && node server.js', `trap '' HUP; make`, 'FOO=1 exec node x', '$EDITOR file', 'while :; do :; done', '']) {
      expect(namesItsProgram(line, 'linux'), line).toBe(false);
    }
    expect(['npm run dev', 'START /wait node x', 'call dev.bat', 'cd /d C:\\x & node x'].map((line) => namesItsProgram(line, 'win32'))).toEqual([true, false, false, false]);
  });

  it('shQuote quotes single quotes', () => {
    expect(shQuote(`it's`)).toBe(`'it'\\''s'`);
  });
});
