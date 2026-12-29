// The shell each session starts, over a core with a fake PTY backend: `terminal.shell` (the test
// override stands for `default` only), a session's own shell (`session.create`'s `shell`, a split's),
// the fallback to the default shell with a notice, a bare name looked up on the login environment's
// PATH once it is captured, a setting changed while sessions run, restart and reopen. The shells are
// empty executable files in a temp folder: the fake PTY never runs them.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { ClosedEntry } from '../../src/core/model';
import type { Disposable, Env, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import { MindalError, type Session, type SessionId } from '../../src/core/protocol';

const ID1 = '11111111-2222-4333-8444-555555555555';
/** The test override: what `default` starts. */
const OVERRIDE = '/bin/bash';

class FakePty implements PtyProcess {
  static nextPid = 7000;
  readonly pid = FakePty.nextPid++;
  readonly written: string[] = [];
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  constructor(readonly options: PtySpawnOptions) {
    // The first prompt (with its OSC 133 A mark) makes the session ready after the settle period.
    setTimeout(() => this.output('\x1b]133;A\x07$ '), 0);
  }
  get session(): string {
    return this.options.env.MINDAL_SESSION_ID ?? '';
  }
  write(data: string | Buffer): void {
    this.written.push(String(data));
  }
  resize(): void {}
  onData(listener: (data: string) => void): Disposable {
    this.dataListeners.push(listener);
    return { dispose: () => {} };
  }
  onExit(listener: (exit: PtyExit) => void): Disposable {
    this.exitListeners.push(listener);
    return { dispose: () => {} };
  }
  kill(): void {
    for (const l of this.exitListeners.splice(0)) l({ exitCode: 129 });
  }
  async foreground(): Promise<string | null | undefined> {
    return null;
  }
  output(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
  /** The shell runs a line in a folder: its OSC 7, prompt, the line (OSC 633 E with the nonce) and its start. */
  run(line: string, cwd: string, nonce: string): void {
    const escaped = line.replace(/\\/g, '\\\\').replace(/;/g, '\\x3b');
    this.output(`\x1b]7;file://host${cwd}\x07\x1b]133;A\x07$ \x1b]133;B\x07\x1b]633;E;${escaped};${nonce}\x07\x1b]133;C\x07`);
  }
}

interface Setup {
  root: string;
  dataDir: string;
  home: string;
  config: string;
  /** Empty executables named zsh, fish, pwsh (`<root>/shells`). */
  shells: string;
  /** The login environment's own PATH folder, with a zsh and a fish of its own. */
  loginBin: string;
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function executable(path: string): void {
  writeFileSync(path, '#!/bin/sh\n');
  chmodSync(path, 0o755);
}

function makeRoot(): Setup {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-sh-')));
  roots.push(root);
  const s: Setup = {
    root,
    dataDir: join(root, 'data'),
    home: join(root, 'home'),
    config: join(root, 'claude'),
    shells: join(root, 'shells'),
    loginBin: join(root, 'login-bin'),
  };
  for (const dir of [s.dataDir, s.home, s.config, s.shells, s.loginBin]) mkdirSync(dir);
  for (const name of ['zsh', 'fish', 'pwsh']) executable(join(s.shells, name));
  for (const name of ['zsh', 'fish']) executable(join(s.loginBin, name));
  return s;
}

function settingsText(shell: string | null, restore = false): string {
  return `${restore ? 'restore:\n  enabled: true\n' : ''}${shell === null ? '' : `terminal:\n  shell: '${shell}'\n`}`;
}

function writeSettings(s: Setup, shell: string | null, restore = false): void {
  writeFileSync(join(s.dataDir, 'settings.yaml'), settingsText(shell, restore));
}

/** Writes the setting while the core runs and waits until the core has read it. */
async function changeSetting(core: Core, s: Setup, shell: string, restore = false): Promise<void> {
  writeSettings(s, shell, restore);
  await vi.waitFor(() => expect(core.settings().values.terminal.shell).toBe(shell), { timeout: 5000 });
}

/** Starts a core over the setup's data folder; every spawn's fake PTY in order. */
async function launch(
  s: Setup,
  loginEnv: Env | Promise<Env> = { PATH: s.loginBin },
  shellCacheMs?: number,
): Promise<{ core: Core; ptys: FakePty[] }> {
  const ptys: FakePty[] = [];
  const backend: PtyBackend = {
    spawn: (options: PtySpawnOptions) => {
      const pty = new FakePty(options);
      ptys.push(pty);
      return pty;
    },
  };
  const core = await startCore({
    dataDir: s.dataDir,
    home: s.home,
    claudeConfigDir: s.config,
    backend,
    shellOverride: OVERRIDE,
    shellEnv: { PATH: s.shells },
    loginEnv,
    snapshotIntervalMs: 60_000,
    saveDebounceMs: 5,
    settingsDebounceMs: 5,
    shellCacheMs,
    host: { killGraceMs: 10, readyQuietMs: 5, integratedReadyQuietMs: 5, promptSettleMs: 1 },
  });
  cores.push(core);
  return { core, ptys };
}

async function quit(core: Core): Promise<void> {
  cores.splice(cores.indexOf(core), 1);
  await core.shutdown();
}

/** The last spawn of a session. */
function spawnOf(ptys: readonly FakePty[], id: SessionId): FakePty {
  const found = ptys.filter((p) => p.session === id).pop();
  if (!found) throw new Error(`${id} was not spawned`);
  return found;
}

const firstSession = (core: Core): SessionId => core.model.listSessions(undefined)[0]!.id;

async function create(core: Core, params: Record<string, unknown> = {}): Promise<Session> {
  const ws = core.model.listWorkspaces()[0]!.id;
  return (await core.dispatch('session.create', { workspace: ws, ...params })) as Session;
}

/**
 * One whole turn of the event loop, its microtasks included: a spawn or a lookup that does not wait
 * for the login environment happens within it.
 */
function settle(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

/** Gives every closed session in `state.json` the saved line `line` (a closed session's resume line). */
function setClosedLines(s: Setup, line: string): void {
  const path = join(s.dataDir, 'state.json');
  const state = JSON.parse(readFileSync(path, 'utf8')) as { closed?: ClosedEntry[] };
  for (const entry of state.closed ?? []) for (const session of entry.sessions) session.restoreLine = { line, cwd: s.home };
  writeFileSync(path, JSON.stringify(state));
}

/** The saved line of a listed closed session. */
const closedLine = (core: Core, id: SessionId): string | undefined => core.model.closedEntry({ session: id }).sessions[0]!.restoreLine?.line;

async function errorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof MindalError ? `${error.code}: ${error.message}` : String(error);
  }
  return 'resolved';
}

describe.skipIf(process.platform === 'win32')('the shell of each session (core, fake PTY)', () => {
  it('a new session runs terminal.shell; default is the test override', async () => {
    const s = makeRoot();
    writeSettings(s, null);
    const { core, ptys } = await launch(s);
    const first = firstSession(core);
    expect(spawnOf(ptys, first).options.file).toBe(OVERRIDE);
    expect(core.host.get(first)!.shellKind).toBe('bash');
    await changeSetting(core, s, join(s.shells, 'zsh'));
    const made = await create(core);
    const pty = spawnOf(ptys, made.id);
    expect([pty.options.file, pty.options.args]).toEqual([join(s.shells, 'zsh'), ['-l']]);
    expect(pty.options.env.ZDOTDIR).toBe(join(s.dataDir, 'shell-integration', 'zsh'));
    expect([core.host.get(made.id)!.shellKind, core.host.get(made.id)!.integrated]).toEqual(['zsh', true]);
    // It follows the setting: no shell of its own.
    expect(made.shell).toBeNull();
  });

  it('a shell that cannot be found starts the default shell with a line saying so', async () => {
    const s = makeRoot();
    writeSettings(s, '/no/such/shell');
    const { core, ptys } = await launch(s);
    const first = firstSession(core);
    expect(spawnOf(ptys, first).options.file).toBe(OVERRIDE);
    const hosted = core.host.get(first)!;
    await hosted.flush();
    expect(hosted.readText()[0]).toBe('mindal: shell not found: /no/such/shell; started the default shell');
    // A named choice of another OS, the same way.
    await changeSetting(core, s, 'cmd');
    const made = await create(core);
    expect(spawnOf(ptys, made.id).options.file).toBe(OVERRIDE);
    await core.host.get(made.id)!.flush();
    expect(core.host.get(made.id)!.readText()[0]).toBe('mindal: shell not found: cmd; started the default shell');
  });

  it('a setting changed while a session runs: it keeps its shell, kind and line syntax; a new one gets the new shell', async () => {
    const s = makeRoot();
    writeSettings(s, null, true);
    const { core, ptys } = await launch(s);
    const a = firstSession(core);
    await changeSetting(core, s, join(s.shells, 'pwsh'), true);
    const b = (await create(core)).id;
    const pb = spawnOf(ptys, b);
    expect(pb.options.file).toBe(join(s.shells, 'pwsh'));
    // A path without arguments starts as a login shell on macOS/Linux; PowerShell takes `-l` too.
    expect(pb.options.args.slice(0, 2)).toEqual(['-l', '-NoExit']);
    expect([core.host.get(a)!.shellKind, core.host.get(b)!.shellKind]).toEqual(['bash', 'pwsh']);
    // `FOO=1 claude` runs claude in a POSIX shell; in PowerShell `FOO=1` is the program.
    spawnOf(ptys, a).run('FOO=1 claude', s.home, core.host.get(a)!.nonce);
    pb.run('FOO=1 claude', s.home, core.host.get(b)!.nonce);
    await vi.waitFor(() => expect(core.model.restoreLineOf(a)?.line).toBe('FOO=1 claude'));
    await core.host.get(b)!.flush();
    expect(core.model.restoreLineOf(b)).toBeNull();
  });

  it('session.create with a shell: found first, else no session; with exec refused; a split inherits it', async () => {
    const s = makeRoot();
    writeSettings(s, null);
    const { core, ptys } = await launch(s);
    const before = core.model.listSessions(undefined).length;
    expect(await errorOf(create(core, { shell: ' /no/such/shell ' }))).toBe('invalid_params: Shell not found: /no/such/shell');
    expect(await errorOf(create(core, { shell: 'cmd' }))).toBe('invalid_params: Shell not found: cmd');
    expect(await errorOf(create(core, { shell: '/no/such/shell', exec: 'cat' }))).toBe('invalid_params: Give either exec or shell, not both');
    expect(core.model.listSessions(undefined)).toHaveLength(before);

    const zsh = join(s.shells, 'zsh');
    const own = await create(core, { shell: zsh });
    expect(own.shell).toBe(zsh);
    expect(spawnOf(ptys, own.id).options.file).toBe(zsh);
    const split = await create(core, { splitOf: own.id });
    expect(split.shell).toBe(zsh);
    expect(spawnOf(ptys, split.id).options.file).toBe(zsh);
    // `default` as an own shell: the default shell (here the override), whatever the setting.
    await changeSetting(core, s, join(s.shells, 'fish'));
    const dflt = await create(core, { shell: 'default' });
    expect(dflt.shell).toBe('default');
    expect(spawnOf(ptys, dflt.id).options.file).toBe(OVERRIDE);
  });

  it('resolutions are reused for a while; session.create looks a missing shell up again', async () => {
    const s = makeRoot();
    const later = join(s.shells, 'later-zsh');
    writeSettings(s, later);
    // An hour: the steps below never outlast a resolution, however slow the machine.
    const { core, ptys } = await launch(s, undefined, 3_600_000);
    // Not found: the default shell, and the miss is remembered.
    expect(spawnOf(ptys, firstSession(core)).options.file).toBe(OVERRIDE);
    executable(join(s.shells, 'later-zsh'));
    // An explicit shell installed just before is found, and a new session of the setting gets it too.
    const own = await create(core, { shell: later });
    expect(spawnOf(ptys, own.id).options.file).toBe(later);
    const following = await create(core);
    expect(spawnOf(ptys, following.id).options.file).toBe(later);
    // Removed: a session started within the cache time still gets the resolved path (no new PATH walk).
    unlinkSync(later);
    const next = await create(core);
    expect(spawnOf(ptys, next.id).options.file).toBe(later);
    // A read of settings.yaml drops what was resolved: the default shell with the notice.
    await changeSetting(core, s, join(s.shells, 'zsh'));
    await changeSetting(core, s, later);
    const after = await create(core);
    expect(spawnOf(ptys, after.id).options.file).toBe(OVERRIDE);
    await core.host.get(after.id)!.flush();
    expect(core.host.get(after.id)!.readText()[0]).toBe(`mindal: shell not found: ${later}; started the default shell`);
  });

  it('an expired resolution is looked up again', async () => {
    const s = makeRoot();
    const later = join(s.shells, 'later-zsh');
    writeSettings(s, later);
    const { core, ptys } = await launch(s, undefined, 0);
    expect(spawnOf(ptys, firstSession(core)).options.file).toBe(OVERRIDE);
    executable(later);
    expect(spawnOf(ptys, (await create(core)).id).options.file).toBe(later);
    unlinkSync(later);
    expect(spawnOf(ptys, (await create(core)).id).options.file).toBe(OVERRIDE);
  });

  it('a bare name waits for the login environment and is looked up on its PATH first', async () => {
    const s = makeRoot();
    writeSettings(s, 'zsh');
    let resolveLogin!: (env: Env) => void;
    const loginEnv = new Promise<Env>((r) => (resolveLogin = r));
    const { core, ptys } = await launch(s, loginEnv);
    const first = firstSession(core);
    let made: Session | null = null;
    const creating = create(core, { shell: 'fish' }).then((x) => (made = x));
    const missing = errorOf(create(core, { shell: 'nosuchshell' }));
    let spawned = false;
    void core.host.get(first)!.whenSpawned().then(() => (spawned = true));
    await settle();
    expect(ptys).toHaveLength(0);
    expect([core.host.get(first)!.state, spawned, made]).toEqual(['starting', false, null]);
    resolveLogin({ PATH: s.loginBin });
    await creating;
    expect(await missing).toBe('invalid_params: Shell not found: nosuchshell');
    await core.host.get(first)!.whenSpawned();
    // The login PATH's zsh, not the app PATH's.
    expect(spawnOf(ptys, first).options.file).toBe(join(s.loginBin, 'zsh'));
    expect(spawnOf(ptys, made!.id).options.file).toBe(join(s.loginBin, 'fish'));
    // Once captured, a name is resolved at once: pwsh is only on the app's PATH.
    await changeSetting(core, s, 'pwsh');
    const pwsh = await create(core);
    expect(spawnOf(ptys, pwsh.id).options.file).toBe(join(s.shells, 'pwsh'));
  });

  it('a restored session whose shell waits for the login environment still gets its saved Claude line typed', async () => {
    const s = makeRoot();
    writeSettings(s, 'zsh', true);
    const proj = join(s.root, 'proj');
    mkdirSync(proj);
    const conv = join(s.config, 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(conv, { recursive: true });
    writeFileSync(join(conv, `${ID1}.jsonl`), '{"type":"user"}\n');

    const run1 = await launch(s);
    const id = firstSession(run1.core);
    await run1.core.host.get(id)!.whenReady(1000, true);
    spawnOf(run1.ptys, id).run('claude', proj, run1.core.host.get(id)!.nonce);
    await vi.waitFor(() => expect(run1.core.model.restoreLineOf(id)?.line).toBe('claude'));
    await run1.core.dispatch('session.setBar', { session: id, items: [], claudeSession: ID1 });
    await quit(run1.core);

    let resolveLogin!: (env: Env) => void;
    const run2 = await launch(s, new Promise<Env>((r) => (resolveLogin = r)));
    let spawned = false;
    void run2.core.host.get(id)!.whenSpawned().then(() => (spawned = true));
    await settle();
    expect([run2.ptys.length, spawned]).toEqual([0, false]);
    resolveLogin({ PATH: s.loginBin });
    await run2.core.whenRestored();
    const pty = spawnOf(run2.ptys, id);
    expect(pty.options.file).toBe(join(s.loginBin, 'zsh'));
    expect(pty.written.join('')).toBe(`claude --resume ${ID1}\r`);
  });

  it("restore turned off drops a closed line's VAR=value words with the quoting of the shell its session would start", async () => {
    const s = makeRoot();
    // `pwsh` as a bare name is only on the login PATH here.
    executable(join(s.loginBin, 'pwsh'));
    rmSync(join(s.shells, 'pwsh'));
    writeSettings(s, null, true);
    const run1 = await launch(s);
    const following = (await create(run1.core)).id;
    const pwsh = (await create(run1.core, { shell: 'pwsh' })).id;
    const zsh = (await create(run1.core, { shell: 'zsh' })).id;
    for (const id of [following, pwsh, zsh]) await run1.core.dispatch('session.close', { session: id });
    await quit(run1.core);
    setClosedLines(s, 'FOO=1 claude');

    // At a startup with restore off, before the login environment is captured: the posix line at
    // once; `pwsh` and `zsh` are not known yet, so their lines wait for the capture.
    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    let resolveLogin!: (env: Env) => void;
    const run2 = await launch(s, new Promise<Env>((r) => (resolveLogin = r)));
    expect([following, pwsh, zsh].map((id) => closedLine(run2.core, id))).toEqual(['claude', 'FOO=1 claude', 'FOO=1 claude']);
    resolveLogin({ PATH: s.loginBin });
    // In PowerShell `FOO=1` is the program: its line stays as it is.
    await vi.waitFor(() => expect(closedLine(run2.core, zsh)).toBe('claude'));
    expect(closedLine(run2.core, pwsh)).toBe('FOO=1 claude');
    await quit(run2.core);

    // Turned off while Mindal runs (the login environment captured).
    setClosedLines(s, 'FOO=1 claude');
    writeSettings(s, null, true);
    const run3 = await launch(s);
    expect([following, pwsh, zsh].map((id) => closedLine(run3.core, id))).toEqual(['FOO=1 claude', 'FOO=1 claude', 'FOO=1 claude']);
    writeFileSync(join(s.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    await vi.waitFor(() => expect(closedLine(run3.core, following)).toBe('claude'), { timeout: 5000 });
    expect([closedLine(run3.core, pwsh), closedLine(run3.core, zsh)]).toEqual(['FOO=1 claude', 'claude']);
  });

  it('restart and reopen: a following session gets the setting of now, a session with its own shell keeps it', async () => {
    const s = makeRoot();
    writeSettings(s, null);
    const zsh = join(s.shells, 'zsh');
    const run1 = await launch(s);
    const following = firstSession(run1.core);
    const own = (await create(run1.core, { shell: zsh })).id;
    await quit(run1.core);

    writeSettings(s, join(s.shells, 'fish'));
    const { core, ptys } = await launch(s);
    expect(spawnOf(ptys, following).options.file).toBe(join(s.shells, 'fish'));
    expect(spawnOf(ptys, own).options.file).toBe(zsh);

    await changeSetting(core, s, join(s.shells, 'pwsh'));
    for (const id of [following, own]) {
      await core.dispatch('session.close', { session: id });
      await core.dispatch('session.reopen', { session: id });
    }
    await core.whenReopened();
    expect(spawnOf(ptys, following).options.file).toBe(join(s.shells, 'pwsh'));
    expect(spawnOf(ptys, own).options.file).toBe(zsh);
    expect(core.model.getSession(own)!.shell).toBe(zsh);
    expect(core.model.getSession(following)!.shell).toBeNull();
  });
});
