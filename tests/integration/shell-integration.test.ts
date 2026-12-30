// Shell integration, readiness, write and press against real shells: a clean bash
// (`--noprofile --norc`), a login bash and zsh with temp HOME / ZDOTDIR, and the real login $SHELL.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { MindalError } from '../../src/core/protocol';
import { SessionHost, type HostedSession, type SessionSpec } from '../../src/core/session-host';
import { defaultShell, type ShellSpec } from '../../src/core/shell';
import { installShellIntegration } from '../../src/core/shell-integration';
import { hostBackend } from '../host-process';
import { sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
const hasZsh = posix && (() => {
  try {
    execFileSync('zsh', ['-c', 'true']);
    return true;
  } catch {
    return false;
  }
})();
const hasFish = posix && (() => {
  try {
    execFileSync('fish', ['-c', 'true']);
    return true;
  } catch {
    return false;
  }
})();
/** bash ≥ 5.1 turns bracketed paste on by default (macOS ships bash 3.2, which has none). */
const bashPastes = posix && Number(execFileSync('/bin/bash', ['-c', 'echo $((BASH_VERSINFO[0] * 10 + BASH_VERSINFO[1]))'], { encoding: 'utf8' }).trim()) >= 51;

// realpath: macOS reports /private/var/… for the temp folder in OSC 7.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-si-')));
const integrationDir = join(root, 'shell-integration');
const binDir = join(root, 'bin');
mkdirSync(binDir);
installShellIntegration(integrationDir);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cwdEvents: string[] = [];
/** The command lines of the OSC 133 C marks (OSC 633 E), in order. */
const commandLines: Array<string | null> = [];
/** The exit codes of the shell's own command ends (OSC 133 D with the session's nonce), in order. */
const lineEnds: Array<number | null> = [];
let host: SessionHost | undefined;

function makeHost(shell: ShellSpec, env: Record<string, string | undefined>): SessionHost {
  cwdEvents.length = 0;
  commandLines.length = 0;
  lineEnds.length = 0;
  host = new SessionHost({
    backend: hostBackend(root),
    shellFor: () => ({ shell, notice: null }),
    shellEnv: env,
    loginEnv: sanitizedEnv(),
    socket: join(root, 'mindal.sock'),
    binDir,
    shellIntegrationDir: integrationDir,
    killGraceMs: 500,
    events: {
      onCwd: (_id, cwd) => cwdEvents.push(cwd),
      onCommandStart: (_id, line) => commandLines.push(line),
      onLineEnd: (_id, code) => lineEnds.push(code),
    },
  });
  return host;
}

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

let counter = 0;
const shellSession = (cwd = root): SessionSpec => ({ id: `s_si${++counter}`, workspace: 'ws_test', cwd, mode: 'shell', exec: null, shell: null });

function recorder(s: HostedSession): { text: () => string } {
  const chunks: string[] = [];
  s.onOutput((d) => chunks.push(d));
  return { text: () => chunks.join('') };
}

async function waitForLine(s: HostedSession, predicate: (line: string) => boolean, timeout = 10_000): Promise<string> {
  return vi.waitFor(
    async () => {
      const text = await s.readText();
      const line = text.split('\n').find(predicate);
      if (line === undefined) throw new Error(`no matching line in:\n${text}`);
      return line;
    },
    { timeout, interval: 25 },
  );
}

async function run(s: HostedSession, command: string): Promise<void> {
  await s.write(command);
  await s.press('enter');
}

/**
 * Types `echo 'a<newline>b<tab>c'` as keys: Enter inside the open quote continues the line and
 * Ctrl+V inserts the tab itself (no completion), so the shell's line holds both control characters.
 * `continued`: the prompt of the continued line, when the shell starts its line editor anew for it;
 * until then the terminal itself would take the Ctrl+V.
 */
async function typeControlLine(s: HostedSession, continued?: string): Promise<void> {
  await s.write("echo 'a");
  await s.press('enter');
  if (continued) await waitForLine(s, (line) => line === continued);
  await s.write('b');
  await s.press('ctrl+v');
  await s.press('tab');
  await s.write("c'");
  await s.press('enter');
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'resolved';
  } catch (error) {
    return error instanceof MindalError ? error.code : String(error);
  }
}

/** A temp HOME (and optional ZDOTDIR) with the given startup files. */
function makeHome(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  return dir;
}

const cleanBash: ShellSpec = { file: '/bin/bash', args: ['--noprofile', '--norc'] };

describe.runIf(posix)('bash with shell integration', () => {
  const env = () => ({ ...sanitizedEnv(), HOME: makeHome('bash-home', {}), PS1: '$ ' });

  it('a write before the prompt is ready is not lost; Enter runs it', async () => {
    const s = makeHost(cleanBash, env()).start(shellSession());
    const out = recorder(s);
    expect(s.ready).toBe(false);
    await s.write('echo $((6*7))');
    expect(s.ready).toBe(true);
    expect(out.text()).toContain('\x1b]133;A\x07'); // ready from the prompt mark
    await s.press('enter');
    await waitForLine(s, (l) => l === '42');
  });

  it('reports the cwd with OSC 7 (encoded) and the command marks C and D with the exit code', async () => {
    const odd = join(root, 'a b%c', 'é');
    mkdirSync(odd, { recursive: true });
    const s = makeHost(cleanBash, env()).start(shellSession());
    const out = recorder(s);
    await s.whenReady();
    await vi.waitFor(() => expect(cwdEvents).toContain(root));
    await run(s, `cd '${odd}'`);
    await vi.waitFor(() => expect(cwdEvents[cwdEvents.length - 1]).toBe(odd));
    await run(s, `sh -c 'exit 3'`); // a lone `( … )` does not trigger bash's DEBUG trap
    await vi.waitFor(() => expect(out.text()).toContain(`\x1b]133;D;3;${s.nonce}\x07`));
    expect(out.text()).toContain('\x1b]133;C\x07');
    await vi.waitFor(() => expect(lineEnds).toEqual([0, 3]));
    // A D a program prints (no nonce) is not the shell's end of the line.
    await run(s, `printf '\\033]133;D;0\\007\\033]133;D;5;not-the-nonce\\007'; sh -c 'exit 6'`);
    await vi.waitFor(() => expect(lineEnds).toEqual([0, 3, 6]));
  });

  it('reports a line with a newline and a tab unescaped (OSC 633 E \\xNN)', async () => {
    const s = makeHost(cleanBash, env()).start(shellSession());
    await s.whenReady();
    await typeControlLine(s, '>');
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe("echo 'a\nb\tc'"));
  });

  it('reports each command line as typed (OSC 633 E); a line kept out of the history reports the command that runs', async () => {
    const rc = makeHome('bash-lines-home', {
      '.bashrc': "PS1='$ '\nHISTCONTROL=ignorespace\nclaude() { :; }\nalias ll='echo listed'\n",
    });
    const s = makeHost({ file: '/bin/bash', args: [] }, { ...sanitizedEnv(), HOME: rc }).start(shellSession());
    const out = recorder(s);
    await s.whenReady();
    await run(s, 'claude --model opus "do the task"');
    await vi.waitFor(() => expect(commandLines).toEqual(['claude --model opus "do the task"']));
    expect(out.text()).toContain(`;${s.nonce}\x07\x1b]133;C\x07`);
    // ignorespace: `history 1` would still show the claude line.
    await run(s, ' echo hidden');
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe('echo hidden'));
    await run(s, `echo 'a;b\\c' && echo "x y"`);
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe(`echo 'a;b\\c' && echo "x y"`));
    await run(s, 'll');
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe('ll'));
    // The same line again (no ignoredups here): a new history entry, reported again.
    await run(s, 'll');
    await vi.waitFor(() => expect(commandLines).toHaveLength(5));
    expect(commandLines.at(-1)).toBe('ll');
    // The nonce is not in the environment of what the shell runs; a line a program prints is none.
    await run(s, `echo "nonce=[\${MINDAL_NONCE-}]"; printf '\\033]633;E;claude evil\\007\\033]133;C\\007'`);
    await waitForLine(s, (l) => l === 'nonce=[]');
    await run(s, 'echo done');
    await vi.waitFor(() => expect(commandLines).toHaveLength(7));
    expect(commandLines.at(-1)).toBe('echo done');
    expect(commandLines).not.toContain('claude evil');
  });

  it('a write into a running program (cat) goes through at once', async () => {
    const s = makeHost(cleanBash, env()).start(shellSession());
    const out = recorder(s);
    await run(s, 'cat');
    await vi.waitFor(() => expect(out.text()).toContain('\x1b]133;C\x07'));
    const started = Date.now();
    await s.write('meow');
    expect(Date.now() - started).toBeLessThan(500);
    await s.press('enter');
    await vi.waitFor(async () => {
      expect((await s.readText()).split('\n').filter((l) => l === 'meow')).toHaveLength(2); // the tty echo and cat's copy
    });
    await s.press('ctrl+d');
    await vi.waitFor(() => expect(out.text()).toContain(`\x1b]133;D;0;${s.nonce}\x07`));
  });

  it('write and press to an exited session fail with `exited`', async () => {
    const s = makeHost(cleanBash, env()).start({ ...shellSession(), mode: 'exec', exec: 'true' });
    await s.whenExited();
    expect(await errorCode(s.write('x'))).toBe('exited');
    expect(await errorCode(s.press('enter'))).toBe('exited');
  });

  it('a login bash loads the profile, then puts the mindal folder first on PATH again', async () => {
    const home = makeHome('bash-login-home', { '.bash_profile': 'export PROFILE_LOADED=yes\nPATH=/early/bin:$PATH\nPS1="$ "\n' });
    const s = makeHost({ file: '/bin/bash', args: ['-l'] }, { ...sanitizedEnv(), HOME: home }).start(shellSession());
    await run(s, 'echo "profile=$PROFILE_LOADED first=${PATH%%:*} login=${MINDAL_SHELL_LOGIN-unset}"');
    await waitForLine(s, (l) => l === `profile=yes first=${binDir} login=unset`);
  });

  it.runIf(bashPastes)('multi-line write does not run before Enter (bracketed paste)', async () => {
    const s = makeHost(cleanBash, env()).start(shellSession());
    await s.write('echo one\necho two');
    // The line editor shows the whole paste, and nothing has run.
    await waitForLine(s, (l) => l.endsWith('echo two'));
    expect((await s.readText()).split('\n')).not.toContain('one');
    await s.press('enter');
    await waitForLine(s, (l) => l === 'two');
  });
});

describe.runIf(hasZsh)('zsh with shell integration', () => {
  // Ubuntu's /etc/zsh/zshrc runs compinit, which on the GitHub runner finds "insecure
  // directories" and waits for a y/n answer before the first prompt; this is Ubuntu's opt-out.
  const zshBaseEnv = () => ({ ...sanitizedEnv(), skip_global_compinit: '1' });
  function zshEnv(name: string, files: Record<string, string>) {
    const home = makeHome(`${name}-home`, {});
    const zdot = makeHome(`${name}-zdot`, files);
    return { home, zdot, env: { ...zshBaseEnv(), HOME: home, ZDOTDIR: zdot } };
  }

  it('loads the user startup files from their ZDOTDIR, restores ZDOTDIR and keeps mindal first on PATH', async () => {
    const { zdot, env } = zshEnv('zsh-files', {
      '.zshenv': 'export ZENV=1\n',
      '.zprofile': 'export ZPROFILE=1\npath=(/early/bin $path)\n',
      '.zshrc': "PS1='%# '\nexport ZSHRC=1\n",
      '.zlogin': 'export ZLOGIN=1\n',
    });
    const s = makeHost({ file: 'zsh', args: ['-l'] }, env).start(shellSession());
    await run(s, 'echo "files=$ZENV$ZPROFILE$ZSHRC$ZLOGIN zdotdir=$ZDOTDIR user=${MINDAL_USER_ZDOTDIR-unset} first=${PATH%%:*}"');
    await waitForLine(s, (l) => l === `files=1111 zdotdir=${zdot} user=unset first=${binDir}`);
    // A child zsh gets the user's ZDOTDIR, not Mindal's.
    await run(s, `zsh -c 'echo "child=$ZDOTDIR"'`);
    await waitForLine(s, (l) => l === `child=${zdot}`);
  });

  it('without a ZDOTDIR it loads the files from HOME and leaves ZDOTDIR unset', async () => {
    const home = makeHome('zsh-nozdot', { '.zshrc': "PS1='%# '\nexport HOMERC=1\n" });
    const env: Record<string, string | undefined> = { ...zshBaseEnv(), HOME: home };
    delete env.ZDOTDIR;
    const s = makeHost({ file: 'zsh', args: [] }, env).start(shellSession());
    await run(s, 'echo "rc=$HOMERC zdotdir=${ZDOTDIR-unset}"');
    await waitForLine(s, (l) => l === 'rc=1 zdotdir=unset');
  });

  it('a write before the prompt is ready is not lost; Enter runs it', async () => {
    const { env } = zshEnv('zsh-ready', { '.zshrc': "PS1='%# '\n" });
    const s = makeHost({ file: 'zsh', args: ['-l'] }, env).start(shellSession());
    const out = recorder(s);
    await s.write('echo $((6*7))');
    expect(out.text()).toContain('\x1b]133;A\x07');
    await s.press('enter');
    await waitForLine(s, (l) => l === '42');
  });

  it('reports each command line as typed (OSC 633 E), also one the history keeps out', async () => {
    const { env } = zshEnv('zsh-lines', { '.zshrc': "PS1='%# '\nsetopt hist_ignore_space\nclaude() { :; }\n" });
    const s = makeHost({ file: 'zsh', args: [] }, env).start(shellSession());
    const out = recorder(s);
    await s.whenReady();
    await run(s, 'claude --model opus "do the task"');
    await vi.waitFor(() => expect(commandLines).toEqual(['claude --model opus "do the task"']));
    expect(out.text()).toContain(`;${s.nonce}\x07\x1b]133;C\x07`);
    await run(s, ' echo hidden');
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe(' echo hidden'));
    await run(s, `echo 'a;b\\c' && echo "x y"`);
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe(`echo 'a;b\\c' && echo "x y"`));
    // The nonce is not in the environment of what the shell runs; a line a program prints is none.
    await run(s, `echo "nonce=[\${MINDAL_NONCE-}]"; printf '\\033]633;E;claude evil\\007\\033]133;C\\007'`);
    await waitForLine(s, (l) => l === 'nonce=[]');
    await run(s, 'echo done');
    await vi.waitFor(() => expect(commandLines).toHaveLength(5));
    expect(commandLines.at(-1)).toBe('echo done');
    expect(commandLines).not.toContain('claude evil');
  });

  it("reports the line when the user's own preexec hooks send OSC 133 C too, before or after Mindal's", async () => {
    // One hook from .zshrc (Mindal's preexec runs before it), one a precmd puts first at the first
    // prompt (it runs before Mindal's): both print a C, as iTerm2's or Powerlevel10k's integration does.
    const { env } = zshEnv('zsh-foreign-c', {
      '.zshrc': [
        "PS1='%# '",
        "__user_preexec() { printf '\\033]133;C;user\\007'; }",
        'preexec_functions+=(__user_preexec)',
        "__late_preexec() { printf '\\033]133;C\\007'; }",
        '__late_added=0',
        '__late_add() { (( __late_added )) && return; __late_added=1; preexec_functions=(__late_preexec ${preexec_functions[@]}); }',
        'precmd_functions+=(__late_add)',
        '',
      ].join('\n'),
    });
    const s = makeHost({ file: 'zsh', args: [] }, env).start(shellSession());
    const out = recorder(s);
    await s.whenReady();
    await run(s, 'echo one');
    await vi.waitFor(() => expect(commandLines).toContain('echo one'));
    // The late hook's C came first, the .zshrc hook's after Mindal's.
    expect(out.text()).toContain(`\x1b]133;C\x07\x1b]633;E;echo one;${s.nonce}\x07\x1b]133;C\x07\x1b]133;C;user\x07`);
    await run(s, 'echo two');
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe('echo two'));
    expect(commandLines.filter((line) => line !== null)).toEqual(['echo one', 'echo two']);
    await vi.waitFor(() => expect(lineEnds).toEqual([0, 0]));
  });

  it('multi-line write does not run before Enter (bracketed paste)', async () => {
    const { env } = zshEnv('zsh-paste', { '.zshrc': "PS1='%# '\n" });
    const s = makeHost({ file: 'zsh', args: [] }, env).start(shellSession());
    await s.write('echo one\necho two');
    // The line editor shows the whole paste, and nothing has run.
    await waitForLine(s, (l) => l.endsWith('echo two'));
    expect((await s.readText()).split('\n')).not.toContain('one');
    await s.press('enter');
    await waitForLine(s, (l) => l === 'two');
    expect((await s.readText()).split('\n')).toContain('one');
  });

  it('reports the cwd with OSC 7 (encoded) and the command marks C and D with the exit code', async () => {
    const odd = join(root, 'z y%x', 'ü');
    mkdirSync(odd, { recursive: true });
    const { env } = zshEnv('zsh-osc', { '.zshrc': "PS1='%# '\n" });
    const s = makeHost({ file: 'zsh', args: [] }, env).start(shellSession());
    const out = recorder(s);
    await s.whenReady();
    await vi.waitFor(() => expect(cwdEvents).toContain(root));
    await run(s, `cd '${odd}'`);
    await vi.waitFor(() => expect(cwdEvents[cwdEvents.length - 1]).toBe(odd));
    await run(s, '(exit 4)');
    await vi.waitFor(() => expect(out.text()).toContain(`\x1b]133;D;4;${s.nonce}\x07`));
    expect(out.text()).toContain('\x1b]133;C\x07');
    await vi.waitFor(() => expect(lineEnds).toEqual([0, 4]));
    // A D a program prints (no nonce) is not the shell's end of the line.
    await run(s, `printf '\\033]133;D;0\\007\\033]133;D;5;not-the-nonce\\007'; (exit 6)`);
    await vi.waitFor(() => expect(lineEnds).toEqual([0, 4, 6]));
  });

  it('reports a line with a newline and a tab unescaped (OSC 633 E \\xNN)', async () => {
    const { env } = zshEnv('zsh-control', { '.zshrc': "PS1='%# '\nbindkey -e\n" });
    const s = makeHost({ file: 'zsh', args: [] }, env).start(shellSession());
    await s.whenReady();
    await typeControlLine(s, 'quote>');
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe("echo 'a\nb\tc'"));
  });
});

describe.runIf(hasFish)('fish with shell integration', () => {
  it('reports a line with a newline and a tab unescaped (OSC 633 E \\xNN) and ends it with the nonce', async () => {
    const home = makeHome('fish-home', {});
    const config = join(home, '.config', 'fish');
    mkdirSync(config, { recursive: true });
    // Ctrl+V inserts a tab (fish binds it to paste); no greeting, a plain prompt.
    writeFileSync(
      join(config, 'config.fish'),
      "set -g fish_greeting\nfunction fish_prompt; echo -n '> '; end\nfunction fish_user_key_bindings; bind \\cv 'commandline -i \\t'; end\n",
    );
    const env = { ...sanitizedEnv(), HOME: home, XDG_CONFIG_HOME: join(home, '.config') };
    const s = makeHost({ file: 'fish', args: [] }, env).start(shellSession());
    const out = recorder(s);
    await s.whenReady(20_000);
    await typeControlLine(s);
    await vi.waitFor(() => expect(commandLines.at(-1)).toBe("echo 'a\nb\tc'"));
    await vi.waitFor(() => expect(out.text()).toContain(`\x1b]133;D;0;${s.nonce}\x07`));
    await vi.waitFor(() => expect(lineEnds).toEqual([0]));
  }, 40_000);
});

describe.runIf(posix)('the real login shell', () => {
  it('reaches readiness and runs a command', async () => {
    const s = makeHost(defaultShell(), sanitizedEnv()).start(shellSession());
    await s.whenReady(20_000);
    await run(s, 'echo $((6*7))');
    await waitForLine(s, (l) => l === '42', 15_000);
  }, 40_000);
});

describe.runIf(posix)('the bash script under MSYS (Git Bash)', () => {
  // Git Bash gets MINDAL_BIN as a Windows path; its PATH holds POSIX paths. A fake `cygpath`
  // stands in for MSYS's: the script puts its POSIX form first on PATH, once.
  const fakeBin = join(root, 'msys-bin');
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, 'cygpath'), '#!/bin/sh\n[ "$1" = -u ] && [ "$2" = \'C:\\Mindal\\bin\' ] && printf \'/c/Mindal/bin\\n\'\n');
  chmodSync(join(fakeBin, 'cygpath'), 0o755);
  const home = join(root, 'msys-home');
  mkdirSync(home);

  function pathAfterScript(mindalBin: string, path: string): { path: string; bin: string } {
    const out = execFileSync(
      '/bin/bash',
      ['--rcfile', join(integrationDir, 'bash', 'mindal.bash'), '-i', '-c', 'printf "<<PATH=%s>>\\n<<BIN=%s>>\\n" "$PATH" "$MINDAL_BIN"'],
      { env: { HOME: home, PATH: path, MINDAL_BIN: mindalBin, MINDAL_SHELL_NORC: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    // Between markers: a system bashrc (Debian's sudo hint) may print to stdout first.
    return { path: /<<PATH=(.*)>>/.exec(out)?.[1] ?? '', bin: /<<BIN=(.*)>>/.exec(out)?.[1] ?? '' };
  }

  it('puts the cygpath form of a Windows MINDAL_BIN first on PATH; MINDAL_BIN stays as it is', () => {
    const result = pathAfterScript('C:\\Mindal\\bin', `${fakeBin}:/usr/bin:/c/Mindal/bin:/bin`);
    expect(result.path).toBe(`/c/Mindal/bin:${fakeBin}:/usr/bin:/bin`);
    expect(result.bin).toBe('C:\\Mindal\\bin');
  });

  it('without cygpath, or for a POSIX MINDAL_BIN, the value goes on PATH as it is', () => {
    expect(pathAfterScript('C:\\Mindal\\bin', '/usr/bin:/bin').path).toBe('C:\\Mindal\\bin:/usr/bin:/bin');
    expect(pathAfterScript('/data/bin', `${fakeBin}:/data/bin:/usr/bin:/bin`).path).toBe(`/data/bin:${fakeBin}:/usr/bin:/bin`);
  });
});
