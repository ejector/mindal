// A change of the settings right after the start, which `fs.watch` may say nothing about: macOS
// begins to watch a little after the call returns. Here it never says anything.
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import { FakeBackend } from '../fake-backend';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const watch = (): EventEmitter => {
    const watcher = new EventEmitter();
    return Object.assign(watcher, { close: () => watcher.emit('close') });
  };
  return { ...fs, watch, default: { ...fs, watch } };
});

const root = mkdtempSync(join(tmpdir(), 'mindal-watch-'));
let core: Core | undefined;

afterEach(async () => {
  await core?.shutdown();
  rmSync(root, { recursive: true, force: true });
});

it('is noticed, and nothing is said when nothing changed', async () => {
  const dataDir = join(root, 'data');
  const home = join(root, 'home');
  mkdirSync(home);
  const start = (): Promise<Core> => startCore({ dataDir, home, backend: new FakeBackend(), shellOverride: '/bin/sh', shellEnv: {}, loginEnv: {}, host: { killGraceMs: 10 } });
  core = await start();
  writeFileSync(join(dataDir, 'settings.yaml'), 'terminal:\n  font-size: 21\n');
  await vi.waitFor(() => expect(core!.settings().values.terminal['font-size']).toBe(21), { timeout: 3000 });
  await core.shutdown();

  core = await start();
  const events: string[] = [];
  core.model.subscribe(({ event }) => events.push(event));
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(events).not.toContain('settings.changed');
});
