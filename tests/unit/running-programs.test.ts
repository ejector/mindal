// `core.runningPrograms`: what closing sessions would stop (the window asks before closing them),
// and `core.runId` (random per core start, given to every session as `MINDAL_RUN_ID`), over a core
// with a fake PTY backend.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import type { Session } from '../../src/core/protocol';

class FakePty implements PtyProcess {
  readonly pid = 4242;
  foregroundName: string | null | undefined = null;
  private exitListeners: Array<(e: PtyExit) => void> = [];
  constructor(readonly options: PtySpawnOptions) {}
  write(): void {}
  resize(): void {}
  onData(): Disposable {
    return { dispose: () => {} };
  }
  onExit(listener: (exit: PtyExit) => void): Disposable {
    this.exitListeners.push(listener);
    return { dispose: () => {} };
  }
  kill(): void {
    this.exit(0);
  }
  async foreground(): Promise<string | null | undefined> {
    return this.foregroundName;
  }
  exit(exitCode: number): void {
    for (const l of this.exitListeners.splice(0)) l({ exitCode });
  }
}

class FakeBackend implements PtyBackend {
  readonly spawned: FakePty[] = [];
  spawn(options: PtySpawnOptions): PtyProcess {
    const p = new FakePty(options);
    this.spawned.push(p);
    return p;
  }
  last(): FakePty {
    return this.spawned[this.spawned.length - 1]!;
  }
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(loginEnv: Record<string, string> | Promise<Record<string, string>> = {}, dataDir?: string) {
  const root = mkdtempSync(join(tmpdir(), 'mindal-running-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const backend = new FakeBackend();
  const core = await startCore({
    dataDir: dataDir ?? join(root, 'data'),
    home,
    backend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv,
    snapshotIntervalMs: 60_000,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  const shell = core.model.listSessions(undefined)[0]!;
  return { core, backend, shell, shellPty: backend.spawned[0]!, root };
}

describe('core.runningPrograms', () => {
  it('names the program in a busy shell and leaves idle shells out', async () => {
    const { core, backend, shell, shellPty } = await setup();
    const idle = (await core.dispatch('session.create', { workspace: shell.workspace })) as Session;
    const idlePty = backend.last();
    idlePty.foregroundName = null;
    shellPty.foregroundName = 'claude';
    expect(await core.runningPrograms([shell.id, idle.id])).toEqual(new Map([[shell.id, 'claude']]));
    shellPty.foregroundName = undefined; // cannot tell, no OSC 133 C seen: idle
    expect(await core.runningPrograms([shell.id])).toEqual(new Map());
  });

  it('names a running exec session by its program, and leaves it out once it has exited', async () => {
    let releaseEnv!: (env: Record<string, string>) => void;
    const { core, backend, shell } = await setup(new Promise((resolve) => (releaseEnv = resolve)));
    const exec = (await core.dispatch('session.create', { workspace: shell.workspace, exec: 'FOO=1 /usr/bin/npm run dev' })) as Session;
    // The exec session counts at once, even before its process started (it waits for the login env).
    expect(backend.spawned).toHaveLength(1); // the shell only
    expect(await core.runningPrograms([exec.id])).toEqual(new Map([[exec.id, 'npm']]));
    expect(backend.spawned).toHaveLength(1);
    releaseEnv({});
    await vi.waitFor(() => expect(backend.spawned).toHaveLength(2));
    backend.last().exit(0);
    expect(core.model.getSession(exec.id)?.state).toBe('exited');
    expect(await core.runningPrograms([exec.id])).toEqual(new Map());
  });

  it('leaves out exited, closed and unknown sessions, and checks each session once', async () => {
    const { core, backend, shell, shellPty } = await setup();
    const other = (await core.dispatch('session.create', { workspace: shell.workspace })) as Session;
    backend.last().foregroundName = 'sleep';
    const check = vi.spyOn(backend.last(), 'foreground');
    shellPty.foregroundName = 'vim';
    shellPty.exit(1);
    expect(await core.runningPrograms([shell.id, other.id, other.id, 's_nope'])).toEqual(new Map([[other.id, 'sleep']]));
    expect(check).toHaveBeenCalledTimes(1);
    await core.dispatch('session.close', { session: other.id });
    expect(await core.runningPrograms([other.id])).toEqual(new Map());
  });

  it('is not a protocol method', async () => {
    const { core, shell } = await setup();
    await expect(core.dispatch('session.runningPrograms', { session: shell.id })).rejects.toMatchObject({ code: 'invalid_params' });
  });
});

describe('core.runId', () => {
  it('is a random hex id given to every session as MINDAL_RUN_ID', async () => {
    const { core, shellPty } = await setup();
    expect(core.runId).toMatch(/^[0-9a-f]{16}$/);
    expect(shellPty.options.env.MINDAL_RUN_ID).toBe(core.runId);
  });

  it('differs between two starts on the same data folder', async () => {
    const first = await setup();
    const dataDir = join(first.root, 'data');
    await cores.pop()!.shutdown();
    const second = await setup({}, dataDir);
    expect(second.core.runId).not.toBe(first.core.runId);
    expect(second.shellPty.options.env.MINDAL_RUN_ID).toBe(second.core.runId);
  });
});
