import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { installShellIntegration, SHELL_INTEGRATION_FILES } from '../../src/core/shell-integration';
import { isWslBash, KEEPS_INTEGRATION, shellIntegration, shellKind } from '../../src/core/shell';

const root = mkdtempSync(join(tmpdir(), 'mindal-si-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('installShellIntegration', () => {
  it('writes every script and rewrites only files that differ', () => {
    const dir = join(root, 'install');
    installShellIntegration(dir);
    for (const [relative, content] of Object.entries(SHELL_INTEGRATION_FILES)) {
      expect(readFileSync(join(dir, relative), 'utf8')).toBe(content);
    }
    expect(Object.keys(SHELL_INTEGRATION_FILES)).toEqual(
      expect.arrayContaining(['zsh/.zshenv', 'zsh/.zprofile', 'zsh/.zshrc', 'zsh/mindal.zsh', 'bash/mindal.bash', 'fish/fish/vendor_conf.d/mindal.fish', 'pwsh/mindal.ps1']),
    );
    const bash = join(dir, 'bash/mindal.bash');
    const before = statSync(bash).mtimeMs;
    writeFileSync(join(dir, 'zsh/.zshrc'), 'stale');
    installShellIntegration(dir);
    expect(readFileSync(join(dir, 'zsh/.zshrc'), 'utf8')).toBe(SHELL_INTEGRATION_FILES['zsh/.zshrc']);
    expect(statSync(bash).mtimeMs).toBe(before);
  });

  it('every script emits the prompt mark and re-adds MINDAL_BIN to PATH', () => {
    for (const relative of ['zsh/mindal.zsh', 'bash/mindal.bash', 'fish/fish/vendor_conf.d/mindal.fish', 'pwsh/mindal.ps1']) {
      const script = SHELL_INTEGRATION_FILES[relative]!;
      expect(script, relative).toMatch(/133;A/);
      expect(script, relative).toMatch(/\]7;file:\/\//);
      expect(script, relative).toContain('MINDAL_BIN');
    }
  });

  it('every script marks a running command with OSC 133 C (pwsh through PSReadLine, as VS Code does)', () => {
    for (const relative of ['zsh/mindal.zsh', 'bash/mindal.bash', 'fish/fish/vendor_conf.d/mindal.fish', 'pwsh/mindal.ps1']) {
      expect(SHELL_INTEGRATION_FILES[relative], relative).toMatch(/133;C/);
    }
    const pwsh = SHELL_INTEGRATION_FILES['pwsh/mindal.ps1']!;
    expect(pwsh).toMatch(/if \(Get-Module -Name PSReadLine\)/);
    expect(pwsh).toMatch(/function global:PSConsoleHostReadLine/);
  });
});

describe('the command line (OSC 633 E)', () => {
  it('every script sends the line, escaped, right before OSC 133 C', () => {
    for (const relative of ['zsh/mindal.zsh', 'bash/mindal.bash', 'fish/fish/vendor_conf.d/mindal.fish', 'pwsh/mindal.ps1']) {
      const script = SHELL_INTEGRATION_FILES[relative]!;
      expect(script, relative).toMatch(/633;E;[^\n]*133;C/);
      expect(script, relative).toMatch(/x3b/); // `;` escaped as VS Code does
    }
  });

  it("every shell reads the session's nonce, unsets it and sends it after the line (PowerShell: from its -Command text)", () => {
    const reads: Record<string, string> = {
      'zsh/.zshenv': 'zsh/mindal.zsh',
      'bash/mindal.bash': 'bash/mindal.bash',
      'fish/fish/vendor_conf.d/mindal.fish': 'fish/fish/vendor_conf.d/mindal.fish',
    };
    for (const [reader, sender] of Object.entries(reads)) {
      expect(SHELL_INTEGRATION_FILES[reader], reader).toMatch(/__mindal_?nonce\s*=\s*\$MINDAL_NONCE|set -g __mindal_nonce \$MINDAL_NONCE/i);
      expect(SHELL_INTEGRATION_FILES[reader], reader).toMatch(/unset MINDAL_NONCE|set -e MINDAL_NONCE/);
      expect(SHELL_INTEGRATION_FILES[sender], sender).toMatch(/633;E;[^\n]*nonce/i);
    }
    const pwsh = SHELL_INTEGRATION_FILES['pwsh/mindal.ps1']!;
    expect(pwsh).not.toMatch(/MINDAL_NONCE/);
    expect(pwsh).toMatch(/633;E;[^\n]*\$global:__MindalNonce/);
  });

  it("zsh sends preexec's line; bash the history entry only when the line added one, else $BASH_COMMAND", () => {
    expect(SHELL_INTEGRATION_FILES['zsh/mindal.zsh']).toMatch(/__mindal_escape "\$1"/);
    const bash = SHELL_INTEGRATION_FILES['bash/mindal.bash']!;
    expect(bash).toMatch(/builtin history 1/);
    expect(bash).toMatch(/local line=\$BASH_COMMAND/);
    expect(bash).toMatch(/if \[ "\$__mindal_hist_num" != "\$__mindal_prompt_hist" \]; then line=\$__mindal_hist_text; fi/);
    // bash 3.2: no `${var@Q}`, no associative arrays, no `declare -n`.
    expect(bash).not.toMatch(/@Q\}|declare -A|declare -n|local -n/);
    expect(SHELL_INTEGRATION_FILES['fish/fish/vendor_conf.d/mindal.fish']).toMatch(/__mindal_escape \$argv\[1\]/);
    expect(SHELL_INTEGRATION_FILES['pwsh/mindal.ps1']).toMatch(/__MindalEscape \(\[string\]\$line\)/);
  });
});

describe('shellKind', () => {
  it('recognizes the supported shells by file name', () => {
    expect(shellKind('/bin/zsh')).toBe('zsh');
    expect(shellKind('/usr/local/bin/bash')).toBe('bash');
    expect(shellKind('/opt/homebrew/bin/fish')).toBe('fish');
    expect(shellKind('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe('pwsh');
    expect(shellKind('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')).toBe('pwsh');
    expect(shellKind('/bin/sh')).toBeNull();
    expect(shellKind('/bin/dash')).toBeNull();
  });
});

describe('shellIntegration', () => {
  const dir = '/data/si';
  const env = { PATH: '/usr/bin', HOME: '/home/u' };

  it('zsh: ZDOTDIR points to the shim folder; the user ZDOTDIR is kept for the shim', () => {
    const plain = shellIntegration({ file: '/bin/zsh', args: ['-l'] }, env, dir, 'darwin');
    expect(plain).toEqual({ file: '/bin/zsh', args: ['-l'], env: { ...env, ZDOTDIR: '/data/si/zsh' }, injected: true });
    const custom = shellIntegration({ file: '/bin/zsh', args: [] }, { ...env, ZDOTDIR: '/home/u/.config/zsh' }, dir, 'darwin');
    expect(custom.env).toMatchObject({ ZDOTDIR: '/data/si/zsh', MINDAL_USER_ZDOTDIR: '/home/u/.config/zsh' });
  });

  it('bash: --rcfile instead of -l, with flags for login, --noprofile and --norc', () => {
    const login = shellIntegration({ file: '/bin/bash', args: ['-l'] }, env, dir, 'linux');
    expect(login.args).toEqual(['--rcfile', '/data/si/bash/mindal.bash']);
    expect(login.env).toEqual({ ...env, MINDAL_SHELL_LOGIN: '1' });
    const clean = shellIntegration({ file: '/bin/bash', args: ['--noprofile', '--norc'] }, env, dir, 'linux');
    expect(clean.args).toEqual(['--rcfile', '/data/si/bash/mindal.bash']);
    expect(clean.env).toEqual({ ...env, MINDAL_SHELL_NOPROFILE: '1', MINDAL_SHELL_NORC: '1' });
    expect(clean.injected).toBe(true);
  });

  it('fish: its folder first on XDG_DATA_DIRS, the user value kept', () => {
    const unset = shellIntegration({ file: '/usr/bin/fish', args: ['-l'] }, env, dir, 'linux');
    expect(unset.env).toMatchObject({ XDG_DATA_DIRS: '/data/si/fish:/usr/local/share:/usr/share', MINDAL_USER_XDG_DATA_DIRS: '' });
    const set = shellIntegration({ file: '/usr/bin/fish', args: [] }, { ...env, XDG_DATA_DIRS: '/x:/y' }, dir, 'linux');
    expect(set.env).toMatchObject({ XDG_DATA_DIRS: '/data/si/fish:/x:/y', MINDAL_USER_XDG_DATA_DIRS: '/x:/y' });
  });

  it('PowerShell: -NoExit -Command loading the script', () => {
    const result = shellIntegration({ file: 'C:\\pwsh\\pwsh.exe', args: ['-NoLogo'] }, { Path: 'C:\\x' }, "C:\\Users\\o'k\\si", 'win32');
    expect(result.injected).toBe(true);
    expect(result.args.slice(0, 3)).toEqual(['-NoLogo', '-NoExit', '-Command']);
    expect(result.args[3]).toContain("ReadAllText('C:\\Users\\o''k\\si\\pwsh\\mindal.ps1')");
  });

  it('PowerShell on macOS/Linux (the pwsh choice): -l stays first, the integration kept', () => {
    const result = shellIntegration({ file: '/opt/homebrew/bin/pwsh', args: ['-l', '-NoLogo'] }, env, dir, 'darwin');
    expect(result.injected).toBe(true);
    expect(result.args.slice(0, 4)).toEqual(['-l', '-NoLogo', '-NoExit', '-Command']);
  });

  it("the nonce: in MINDAL_NONCE for zsh, bash and fish; in PowerShell's -Command text, out of its environment", () => {
    const nonce = '0f6b3c2e-1d4a-4b5c-9e8f-7a6b5c4d3e2f';
    for (const file of ['/bin/zsh', '/bin/bash', '/usr/bin/fish']) {
      expect(shellIntegration({ file, args: [] }, env, dir, 'linux', nonce).env.MINDAL_NONCE, file).toBe(nonce);
    }
    const pwsh = shellIntegration({ file: 'C:\\pwsh\\pwsh.exe', args: [] }, { Path: 'C:\\x', MINDAL_NONCE: 'old' }, 'C:\\si', 'win32', nonce);
    expect(pwsh.env.MINDAL_NONCE).toBeUndefined();
    expect(pwsh.args[2]).toMatch(new RegExp(`^\\$global:__MindalNonce = '${nonce}'; try \\{ `));
    // Without a nonce, or for a shell left alone, none is given.
    expect(shellIntegration({ file: '/bin/bash', args: [] }, env, dir, 'linux').env.MINDAL_NONCE).toBeUndefined();
    expect(shellIntegration({ file: '/bin/sh', args: [] }, env, dir, 'linux', nonce).env.MINDAL_NONCE).toBeUndefined();
  });

  it('leaves unsupported shells and non-interactive arguments alone', () => {
    for (const shell of [
      { file: '/bin/sh', args: ['-l'] },
      { file: '/bin/zsh', args: ['-f'] },
      { file: '/bin/bash', args: ['-c', 'echo'] },
      { file: '/bin/bash', args: ['script.sh'] },
      { file: '/usr/bin/fish', args: ['--no-config'] },
      { file: 'pwsh.exe', args: ['-Command', 'x'] },
    ]) {
      const result = shellIntegration(shell, env, dir, 'linux');
      expect(result, shell.file + ' ' + shell.args.join(' ')).toEqual({ file: shell.file, args: shell.args, env, injected: false });
    }
  });

  it('Git Bash on Windows: injected as bash, the rcfile path with forward slashes', () => {
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const result = shellIntegration({ file: gitBash, args: ['--login', '-i'] }, { Path: 'C:\\x' }, 'C:\\Users\\u\\AppData\\Roaming\\mindal\\si', 'win32');
    expect(result.injected).toBe(true);
    expect(result.file).toBe(gitBash);
    expect(result.args).toEqual(['--rcfile', 'C:/Users/u/AppData/Roaming/mindal/si/bash/mindal.bash']);
    expect(result.env.MINDAL_SHELL_LOGIN).toBe('1');
  });

  it("WSL's bash.exe in System32 or Sysnative is left alone; wsl.exe and cmd.exe have no integration", () => {
    expect(isWslBash('C:\\Windows\\System32\\bash.exe', 'win32')).toBe(true);
    expect(isWslBash('C:\\WINDOWS\\Sysnative\\BASH.EXE', 'win32')).toBe(true);
    expect(isWslBash('C:\\Program Files\\Git\\bin\\bash.exe', 'win32')).toBe(false);
    expect(isWslBash('/usr/System32/bash', 'linux')).toBe(false);
    for (const file of ['C:\\Windows\\System32\\bash.exe', 'C:\\Windows\\Sysnative\\bash.exe', 'C:\\Windows\\System32\\wsl.exe', 'C:\\Windows\\System32\\cmd.exe']) {
      const result = shellIntegration({ file, args: [] }, { Path: 'C:\\x' }, 'C:\\si', 'win32', 'nonce');
      expect(result, file).toEqual({ file, args: [], env: { Path: 'C:\\x' }, injected: false });
    }
  });

  it('KEEPS_INTEGRATION lists the arguments that keep the integration, per shell', () => {
    expect(KEEPS_INTEGRATION).toEqual({
      zsh: ['-l', '--login', '-i', '--interactive'],
      bash: ['-l', '--login', '-i', '--noprofile', '--norc'],
      fish: ['-l', '--login', '-i', '--interactive'],
      pwsh: ['-NoLogo', '-NoProfile', '-Login', '-l'],
    });
    const files = { zsh: '/bin/zsh', bash: '/bin/bash', fish: '/usr/bin/fish', pwsh: '/usr/bin/pwsh' };
    for (const [kind, args] of Object.entries(KEEPS_INTEGRATION) as Array<[keyof typeof files, readonly string[]]>) {
      expect(shellIntegration({ file: files[kind], args: [...args] }, env, dir, 'linux').injected, kind).toBe(true);
      expect(shellIntegration({ file: files[kind], args: [...args, '--other'] }, env, dir, 'linux').injected, kind).toBe(false);
    }
    expect(shellIntegration({ file: '/usr/bin/pwsh', args: ['-nologo', '-NOPROFILE'] }, env, dir, 'linux').injected).toBe(true);
  });

  it('does not modify the given environment', () => {
    const given = { ...env };
    shellIntegration({ file: '/bin/bash', args: ['-l'] }, given, dir, 'linux');
    expect(given).toEqual(env);
  });
});
