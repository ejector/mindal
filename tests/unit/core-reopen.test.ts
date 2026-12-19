// The list of closed sessions in the core: the agent API's closes are always recorded as `agent`,
// and the startup prune keeps the history snapshots of the listed closed sessions. Over a core
// with a fake PTY backend.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Disposable, PtyBackend, PtyExit, PtyProcess } from '../../src/core/pty-backend';
import type { Session } from '../../src/core/protocol';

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
    for (const l of this.exitListeners.splice(0)) l({ exitCode: 129 });
  }
  async foreground(): Promise<string | null | undefined> {
    return null;
  }
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dataFolder(): { dataDir: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), 'mindal-reopen-'));
  roots.push(root);
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  mkdirSync(home);
  mkdirSync(dataDir);
  return { dataDir, home };
}

async function start(dataDir: string, home: string): Promise<Core> {
  const backend: PtyBackend = { spawn: () => new FakePty() };
  const core = await startCore({
    dataDir,
    home,
    backend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    saveDebounceMs: 5,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  return core;
}

describe('closed sessions in the core', () => {
  it("records the agent API's closes as agent, whatever by param they carry", async () => {
    const { dataDir, home } = dataFolder();
    const core = await start(dataDir, home);
    const s = (await core.dispatch('session.create', { workspace: core.model.listWorkspaces()[0]!.id, name: 'x' })) as Session;
    await core.dispatch('session.close', { session: s.id, by: 'window' });
    expect(core.model.closedEntry({ session: s.id }).by).toBe('agent');
    expect(() => core.model.closedEntry({ by: 'window' })).toThrow('No closed session to reopen');
  });

  it("keeps the listed closed sessions' snapshots at startup and prunes the others", async () => {
    const { dataDir, home } = dataFolder();
    const first = await start(dataDir, home);
    const closed = (await first.dispatch('session.create', { workspace: first.model.listWorkspaces()[0]!.id, name: 'closed' })) as Session;
    await first.dispatch('session.close', { session: closed.id });
    await first.shutdown();
    cores.splice(cores.indexOf(first), 1);

    const historyDir = join(dataDir, 'history');
    mkdirSync(historyDir, { recursive: true });
    const kept = join(historyDir, `${closed.id}.snap`);
    const orphan = join(historyDir, 's_zzzz.snap');
    writeFileSync(kept, 'closed output\r\n');
    writeFileSync(orphan, 'nobody');

    const second = await start(dataDir, home);
    expect(second.model.isListedClosed(closed.id)).toBe(true);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(orphan)).toBe(false);
  });
});
