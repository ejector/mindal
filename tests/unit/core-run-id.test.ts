// `core.runId`: random per core start, given to every session as `MINDAL_RUN_ID`, over a core with
// a fake PTY backend.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';

class FakePty implements PtyProcess {
  readonly pid = 4242;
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
    for (const l of this.exitListeners.splice(0)) l({ exitCode: 0 });
  }
}

class FakeBackend implements PtyBackend {
  readonly spawned: FakePty[] = [];
  spawn(options: PtySpawnOptions): PtyProcess {
    const p = new FakePty(options);
    this.spawned.push(p);
    return p;
  }
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function start(dataDir?: string) {
  const root = mkdtempSync(join(tmpdir(), 'mindal-runid-'));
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
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  return { core, backend, root };
}

describe('core.runId', () => {
  it('is a random hex id given to every session as MINDAL_RUN_ID', async () => {
    const { core, backend } = await start();
    expect(core.runId).toMatch(/^[0-9a-f]{16}$/);
    expect(backend.spawned[0]!.options.env.MINDAL_RUN_ID).toBe(core.runId);
  });

  it('differs between two starts on the same data folder', async () => {
    const first = await start();
    const dataDir = join(first.root, 'data');
    const firstId = first.core.runId;
    await cores.pop()!.shutdown();
    const second = await start(dataDir);
    expect(second.core.runId).not.toBe(firstId);
    expect(second.backend.spawned[0]!.options.env.MINDAL_RUN_ID).toBe(second.core.runId);
  });
});
