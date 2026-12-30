// One data folder with fake processes (`FakeBackend`), on which one core after the other runs.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { startCore, type Core, type CoreOptions } from '../src/core/core';
import type { SavedSession } from '../src/core/model';
import type { Session, SessionId, Workspace } from '../src/core/protocol';
import { FakeBackend, type FakeProcess } from './fake-backend';

const roots: string[] = [];
const cores: Core[] = [];

/** After each test. */
export async function removeMachines(): Promise<void> {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** Everything that was put off for a moment is done. */
export const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

export class Machine {
  readonly backend = new FakeBackend();
  readonly root = mkdtempSync(join(tmpdir(), 'mindal-adopt-'));
  readonly home = join(this.root, 'home');
  readonly dataDir = join(this.root, 'data');
  core!: Core;

  constructor(settings = '') {
    roots.push(this.root);
    mkdirSync(this.home);
    mkdirSync(this.dataDir);
    if (settings) writeFileSync(join(this.dataDir, 'settings.yaml'), settings);
  }

  async start(options: Partial<CoreOptions> = {}): Promise<Core> {
    const { backend, home, dataDir } = this;
    this.core = await startCore({
      dataDir, home, backend, shellOverride: '/bin/bash', shellEnv: {}, loginEnv: {}, snapshotIntervalMs: 60_000, saveDebounceMs: 0,
      processTable: { read: async () => [], readFresh: async () => [], clear: () => {} },
      host: { killGraceMs: 10, readyQuietMs: 20, promptSettleMs: 5, platform: 'linux' },
      ...options,
    });
    cores.push(this.core);
    return this.core;
  }

  /** The core is killed: what it has not saved is lost, and it does nothing any more. */
  kill(): void {
    this.backend.killMindal();
    this.core.persistence.dispose();
    cores.splice(cores.indexOf(this.core), 1);
  }

  /** Kills the core once what was done is with the processes and on the disk, and starts another. */
  async restart(options: Partial<CoreOptions> = {}): Promise<Core> {
    await vi.waitFor(() => expect(this.saved().sessions.map((s) => s.id)).toEqual(this.core.model.listSessions().map((s) => s.id)));
    await turn();
    this.kill();
    return this.start(options);
  }

  async quit(...how: Parameters<Core['shutdown']>): Promise<void> {
    cores.splice(cores.indexOf(this.core), 1);
    await this.core.shutdown(...how);
  }

  get statePath(): string {
    return join(this.dataDir, 'state.json');
  }

  saved(): { sessions: SavedSession[]; workspaces: Workspace[] } {
    return JSON.parse(readFileSync(this.statePath, 'utf8'));
  }

  /** What the state says of a session. */
  savedSession(id: SessionId): SavedSession | undefined {
    return this.saved().sessions.find((s) => s.id === id);
  }

  /** Everything goes down at once, the processes too. */
  async crash(): Promise<void> {
    this.kill();
    for (const process of this.backend.started) if (!process.ended) await process.die();
  }

  /** What was typed into a session's present process, once it is decided what is. */
  async typed(id: SessionId): Promise<string> {
    await this.core.whenRestored();
    await this.core.whenReopened();
    return this.backend.processOf(id)!.written.join('');
  }

  call<T = Session>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.core.dispatch(method, params) as Promise<T>;
  }

  async open(params: Record<string, unknown> = {}): Promise<{ id: SessionId; program: FakeProcess }> {
    const { id } = await this.call('session.create', { workspace: 'default', ...params });
    await this.core.host.get(id)!.whenSpawned();
    return { id, program: this.backend.processOf(id)! };
  }

  get(id: SessionId): Session {
    return this.core.model.getSession(id)!;
  }

  async read(id: SessionId): Promise<string> {
    return (await this.call<{ text: string }>('session.read', { session: id })).text;
  }

  first(): { id: SessionId; program: FakeProcess } {
    const { id } = this.core.model.listSessions()[0]!;
    return { id, program: this.backend.processOf(id)! };
  }
}
