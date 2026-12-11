// `session.select` (`mindal session select`): the core resolves the session and hands its ID to
// the window (`CoreOptions.onSelect`); without a window it fails with `Mindal has no window`.
// Over a core with a fake PTY backend.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Session, SessionId, Workspace } from '../../src/core/protocol';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';

class FakePty implements PtyProcess {
  readonly pid = 4242;
  private exitListeners: Array<(e: PtyExit) => void> = [];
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
    for (const l of this.exitListeners.splice(0)) l({ exitCode: 0 });
  }
  async foreground(): Promise<string | null | undefined> {
    return null;
  }
}

const fakeBackend: PtyBackend = { spawn: (_options: PtySpawnOptions) => new FakePty() };

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(onSelect?: (session: SessionId) => void): Promise<Core> {
  const root = mkdtempSync(join(tmpdir(), 'mindal-select-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const core = await startCore({
    dataDir: join(root, 'data'),
    home,
    backend: fakeBackend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    host: { killGraceMs: 10 },
    onSelect,
  });
  cores.push(core);
  return core;
}

describe('session.select', () => {
  it('hands the resolved session to the window, by ID or by name in a workspace', async () => {
    const selected: SessionId[] = [];
    const core = await setup((session) => selected.push(session));
    const workspace = (await core.dispatch('workspace.create', { name: 'sel', cwd: tmpdir() })) as Workspace;
    const parent = (await core.dispatch('session.create', { workspace: workspace.id, name: 'parent' })) as Session;
    const child = (await core.dispatch('session.create', { workspace: workspace.id, name: 'child', parent: parent.id })) as Session;
    await core.dispatch('session.fold', { session: parent.id, folded: true });

    expect(await core.dispatch('session.select', { session: child.id })).toMatchObject({ id: child.id, parent: parent.id });
    expect(await core.dispatch('session.select', { session: 'parent', workspace: 'sel' })).toMatchObject({ id: parent.id });
    expect(selected).toEqual([child.id, parent.id]);
    // Selecting changes nothing in the Model: the window unfolds the parents itself.
    expect(core.model.resolveSession({ session: parent.id }).folded).toBe(true);
  });

  it('fails for an unknown session without calling the window', async () => {
    const selected: SessionId[] = [];
    const core = await setup((session) => selected.push(session));
    await expect(core.dispatch('session.select', { session: 's_missing' })).rejects.toMatchObject({ code: 'not_found' });
    expect(selected).toEqual([]);
  });

  it('fails with "Mindal has no window" without a window', async () => {
    const core = await setup();
    const shell = core.model.listSessions(undefined)[0]!;
    await expect(core.dispatch('session.select', { session: shell.id })).rejects.toMatchObject({
      code: 'no_window',
      message: 'Mindal has no window',
    });
  });
});
