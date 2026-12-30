// The saved histories and the state while a session's process does not answer, over a core with a
// fake backend: it must cost the other sessions nothing. And a start when nobody can tell whether
// an earlier Mindal left something running.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Session, SessionId } from '../../src/core/protocol';
import { FakeBackend, type FakeProcess } from '../fake-backend';

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Setup {
  core: Core;
  dataDir: string;
  backend: FakeBackend;
  /** A new session, running. */
  open: (name: string) => Promise<{ id: SessionId; program: FakeProcess }>;
  /** What `history/<id>.snap` holds (`''`: no file). */
  saved: (id: SessionId) => string;
}

async function setup(options: { snapshotIntervalMs?: number; saveDebounceMs?: number; backend?: FakeBackend } = {}): Promise<Setup> {
  const root = mkdtempSync(join(tmpdir(), 'mindal-history-'));
  roots.push(root);
  const [home, dataDir] = [join(root, 'home'), join(root, 'data')];
  mkdirSync(home);
  mkdirSync(dataDir);
  const backend = options.backend ?? new FakeBackend();
  const core = await startCore({
    dataDir,
    home,
    backend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: options.snapshotIntervalMs ?? 60_000,
    saveDebounceMs: options.saveDebounceMs ?? 5,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  const open: Setup['open'] = async (name) => {
    const { id } = (await core.dispatch('session.create', { workspace: 'default', name, cwd: home })) as Session;
    await core.host.get(id)!.whenSpawned();
    return { id, program: backend.processOf(id)! };
  };
  const saved = (id: SessionId): string => {
    const path = join(dataDir, 'history', `${id}.snap`);
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  };
  return { core, dataDir, backend, open, saved };
}

const quit = (core: Core): Promise<void> => {
  cores.splice(cores.indexOf(core), 1);
  return core.shutdown();
};

const sessionNames = (dataDir: string): string[] =>
  (JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8')) as { sessions: Session[] }).sessions.map((session) => session.name);

describe('a session whose process does not answer', () => {
  it('holds up neither the saved histories of the others nor their reopen', async () => {
    const { core, open, saved } = await setup({ snapshotIntervalMs: 20 });
    const [silent, closed, other] = [await open('silent'), await open('closed'), await open('other')];
    silent.program.isSilent = true;
    const asked = vi.spyOn(core.host.get(silent.id)!, 'history');
    await silent.program.output('never saved');
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    // Later rounds go on without it, and do not ask it again.
    for (const text of ['one', 'two']) {
      await other.program.output(text);
      await vi.waitFor(() => expect(saved(other.id)).toContain(text));
    }
    expect(asked).toHaveBeenCalledTimes(1);
    await closed.program.output('old output');
    await core.dispatch('session.close', { session: closed.id });
    await core.dispatch('session.reopen', { session: closed.id });
    expect(((await core.dispatch('session.read', { session: closed.id })) as { text: string }).text).toContain('old output');
    expect(saved(silent.id)).toBe('');
  });

  it('is reopened with the history that was saved last, and does not hold up a reopen behind it for long', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { core, open, saved } = await setup();
    const [silent, other] = [await open('silent'), await open('other')];
    await silent.program.output('saved output');
    await other.program.output('other output');
    await core.saveSnapshots();
    silent.program.isSilent = true;
    await core.dispatch('session.close', { session: silent.id });
    await core.dispatch('session.close', { session: other.id });
    // Its end, which would settle the question for its history, is held up until the reopens are done.
    let endIt = (): void => {};
    vi.spyOn(silent.program, 'signal').mockReturnValue(new Promise((resolve) => (endIt = resolve)));
    await Promise.all([silent.id, other.id].map((session) => core.dispatch('session.reopen', { session })));
    const hosted = core.host.get(silent.id)!;
    expect(await hosted.readText()).toContain('saved output');
    expect(saved(silent.id)).toContain('saved output');
    expect(silent.program.ended).toBe(false);
    endIt();
    await hosted.whenSpawned();
    expect(silent.program.ended).toBe(true);
  });

  it('does not keep the state or the other histories from being saved at the shutdown', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { core, dataDir, backend, open, saved } = await setup({ saveDebounceMs: 60_000 });
    const [silent, other] = [await open('silent'), await open('other')];
    silent.program.isSilent = true;
    await other.program.output('last output');
    await vi.waitFor(() => expect(sessionNames(dataDir)).toContain('other'));
    // A name is saved with a delay.
    await core.dispatch('session.rename', { session: other.id, name: 'renamed' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(sessionNames(dataDir)).not.toContain('renamed');
    const done = quit(core);
    // Before anything is waited for.
    expect(sessionNames(dataDir)).toEqual(expect.arrayContaining(['silent', 'renamed']));
    await vi.waitFor(() => expect(saved(other.id)).toContain('last output'));
    // Nothing was ended before its history was there, or its time was over.
    expect(other.program.signals).toEqual([]);
    await done;
    expect(backend.started.every((process) => process.ended)).toBe(true);
    expect(saved(silent.id)).toBe('');
    expect(error.mock.calls.map((call) => String(call[0]))).toEqual([`Mindal: saving the history of ${silent.id} failed:`]);
  });
});

describe('the saved history', () => {
  it('is saved in the next round when it could not be had', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { open, saved } = await setup({ snapshotIntervalMs: 20 });
    const { id, program } = await open('one');
    const history = vi.spyOn(program, 'history').mockImplementationOnce(() => {
      throw new Error('no memory');
    });
    // The process says only once that something is not saved.
    await program.output('some output');
    await vi.waitFor(() => expect(saved(id)).toContain('some output'));
    expect(history).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe('the start of the core', () => {
  it('goes on when nobody can tell what is still running, and says so', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const backend = new FakeBackend();
    backend.findError = new Error('Cannot tell which sessions are still running: EACCES');
    const { core, open } = await setup({ backend });
    expect(core.leftoversError).toBe('Cannot tell which sessions are still running: EACCES');
    expect(error).toHaveBeenCalledTimes(1);
    expect((await open('one')).program.isRunning).toBe(true);
    const { core: fine } = await setup();
    expect(fine.leftoversError).toBeNull();
  });
});
