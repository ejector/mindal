// `terminal.shell` against real shells, over a core with real hosts: a zsh path (prompt marks and
// the OSC 7 folder, with a temp HOME and ZDOTDIR), a clean bash with arguments that keep the
// integration, `/bin/sh` (not injected: input after the quiet period, a normal exit), a missing
// path (the default shell and the notice) and fish when it is installed. The default shell is the
// test override, a clean bash.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Session } from '../../src/core/protocol';
import { hostBackend } from '../host-process';
import { sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
/** The full path of a program on PATH, or null. */
function which(name: string): string | null {
  if (!posix) return null;
  try {
    return execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}
const zsh = which('zsh');
const fish = which('fish');

// realpath: macOS reports /private/var/… for the temp folder in OSC 7.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-shc-')));
const home = join(root, 'home');
const zdot = join(root, 'zdot');
const folder = join(root, 'some folder');
for (const dir of [home, zdot, folder]) mkdirSync(dir);
writeFileSync(join(zdot, '.zshrc'), "PS1='%# '\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const started: Core[] = [];
let counter = 0;

afterEach(async () => {
  for (const core of started.splice(0)) await core.shutdown();
});

/** A core whose first session follows `terminal.shell: <shell>`; its first session's id. */
async function start(shell: string): Promise<{ core: Core; id: string }> {
  const dataDir = join(root, `data-${++counter}`);
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'settings.yaml'), `terminal:\n  shell: '${shell}'\n`);
  // No user startup files: a temp HOME and ZDOTDIR, no global compinit (Ubuntu's /etc/zsh/zshrc).
  const env = { ...sanitizedEnv(), HOME: home, ZDOTDIR: zdot, PS1: '$ ', skip_global_compinit: '1' };
  // Nor the user's fish config (`XDG_CONFIG_HOME`) or bash/sh startup files (`BASH_ENV`, `ENV`).
  for (const key of ['BASH_ENV', 'ENV', 'XDG_CONFIG_HOME']) delete (env as Record<string, string | undefined>)[key];
  const core = await startCore({
    backend: hostBackend(dataDir),
    dataDir,
    home,
    shellOverride: '/bin/bash --noprofile --norc',
    shellEnv: env,
    loginEnv: env,
    host: { killGraceMs: 300 },
  });
  started.push(core);
  return { core, id: (core.model.listSessions(undefined)[0] as Session).id };
}

async function read(core: Core, session: string): Promise<string> {
  return ((await core.dispatch('session.read', { session })) as { text: string }).text;
}

async function waitForText(core: Core, session: string, needle: RegExp, timeout = 10_000): Promise<string> {
  return vi.waitFor(
    async () => {
      const text = await read(core, session);
      if (!needle.test(text)) throw new Error(`${String(needle)} not in:\n${text}`);
      return text;
    },
    { timeout, interval: 25 },
  );
}

/** Types a line through the agent API (which waits for readiness) and presses Enter. */
async function run(core: Core, session: string, line: string): Promise<void> {
  await core.dispatch('session.write', { session, text: line });
  await core.dispatch('session.press', { session, key: 'enter' });
}

/** The session shows prompt marks (OSC 133 A) and its folder follows `cd` (OSC 7). */
async function expectIntegrated(core: Core, id: string): Promise<void> {
  const hosted = core.host.get(id)!;
  await hosted.whenReady(10_000, true);
  expect(hosted.integrated).toBe(true);
  await run(core, id, `cd '${folder}'`);
  await vi.waitFor(() => expect(core.model.getSession(id)?.cwd).toBe(folder), { timeout: 10_000 });
}

describe.runIf(posix)('terminal.shell (real shells)', () => {
  it.runIf(zsh !== null)('a zsh path: the session runs zsh with prompt marks and its folder', async () => {
    const { core, id } = await start(zsh!);
    await expectIntegrated(core, id);
    expect(core.host.get(id)!.shellKind).toBe('zsh');
    await run(core, id, 'echo "shell=${ZSH_NAME}"');
    await waitForText(core, id, /^shell=zsh$/m);
  });

  it('a clean bash with arguments that keep the integration is injected', async () => {
    const { core, id } = await start('/bin/bash --noprofile --norc');
    await expectIntegrated(core, id);
    expect(core.host.get(id)!.shell).toEqual({ file: '/bin/bash', args: ['--noprofile', '--norc'] });
    await run(core, id, 'echo "mindal=${MINDAL_SESSION_ID}"');
    await waitForText(core, id, new RegExp(`^mindal=${id}$`, 'm'));
  });

  it('/bin/sh is not injected: agent input arrives after the quiet period, and the session exits normally', async () => {
    const { core, id } = await start('/bin/sh');
    const hosted = core.host.get(id)!;
    await run(core, id, 'echo "sum=$((20+22)) session=$MINDAL_SESSION_ID"');
    await waitForText(core, id, new RegExp(`^sum=42 session=${id}$`, 'm'));
    expect([hosted.shellKind, hosted.integrated]).toEqual([null, false]);
    await run(core, id, 'exit');
    await vi.waitFor(() => expect(core.model.getSession(id)).toMatchObject({ state: 'exited', exitCode: 0 }), { timeout: 10_000 });
  });

  it('a missing path starts the default shell with a line saying so', async () => {
    const { core, id } = await start(join(root, 'no-such-shell'));
    await waitForText(core, id, new RegExp(`^mindal: shell not found: ${join(root, 'no-such-shell')}; started the default shell$`, 'm'));
    expect(core.host.get(id)!.shell).toEqual({ file: '/bin/bash', args: ['--noprofile', '--norc'] });
    await expectIntegrated(core, id);
  });

  it.runIf(fish !== null)('a fish path: prompt marks and its folder', async () => {
    const { core, id } = await start(fish!);
    await expectIntegrated(core, id);
    expect(core.host.get(id)!.shellKind).toBe('fish');
  });
});
