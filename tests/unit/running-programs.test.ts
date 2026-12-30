// `core.runningPrograms`: what closing sessions would stop (the window asks before closing them),
// and the sessions' run ids (`MINDAL_RUN_ID`, random per start of a session's program), over a core
// with a fake backend.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Session } from '../../src/core/protocol';
import type { SessionStart } from '../../src/core/session-backend';
import { FakeBackend } from '../fake-backend';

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
  return { core, backend, shell, shellProgram: backend.started[0]!, root };
}

describe('core.runningPrograms', () => {
  it('names the program in a busy shell and leaves idle shells out', async () => {
    const { core, backend, shell, shellProgram } = await setup();
    const idle = (await core.dispatch('session.create', { workspace: shell.workspace })) as Session;
    const idleProgram = backend.last();
    idleProgram.foreground = null;
    shellProgram.foreground = 'claude';
    expect(await core.runningPrograms([shell.id, idle.id])).toEqual(new Map([[shell.id, 'claude']]));
    shellProgram.foreground = undefined; // cannot tell, no OSC 133 C seen: idle
    expect(await core.runningPrograms([shell.id])).toEqual(new Map());
  });

  it('names a running exec session by its program, and leaves it out once it has exited', async () => {
    let releaseEnv!: (env: Record<string, string>) => void;
    const { core, backend, shell } = await setup(new Promise((resolve) => (releaseEnv = resolve)));
    const exec = (await core.dispatch('session.create', { workspace: shell.workspace, exec: 'FOO=1 /usr/bin/npm run dev' })) as Session;
    // The exec session counts at once, even before its process started (it waits for the login env).
    expect(backend.started).toHaveLength(1); // the shell only
    expect(await core.runningPrograms([exec.id])).toEqual(new Map([[exec.id, 'npm']]));
    expect(backend.started).toHaveLength(1);
    releaseEnv({});
    await vi.waitFor(() => expect(backend.started).toHaveLength(2));
    await core.host.get(exec.id)!.whenSpawned();
    await backend.last().exit(0);
    expect(core.model.getSession(exec.id)?.state).toBe('exited');
    expect(await core.runningPrograms([exec.id])).toEqual(new Map());
  });

  it('leaves out exited, closed and unknown sessions, and checks each session once', async () => {
    const { core, backend, shell, shellProgram } = await setup();
    const other = (await core.dispatch('session.create', { workspace: shell.workspace })) as Session;
    backend.last().foreground = 'sleep';
    shellProgram.foreground = 'vim';
    await shellProgram.exit(1);
    expect(await core.runningPrograms([shell.id, other.id, other.id, 's_nope'])).toEqual(new Map([[other.id, 'sleep']]));
    expect(backend.last().foregroundAsked).toHaveLength(1);
    await core.dispatch('session.close', { session: other.id });
    expect(await core.runningPrograms([other.id])).toEqual(new Map());
  });

  it('is not a protocol method', async () => {
    const { core, shell } = await setup();
    await expect(core.dispatch('session.runningPrograms', { session: shell.id })).rejects.toMatchObject({ code: 'invalid_params' });
  });
});

describe('core.programsToLose', () => {
  it('names the program in the foreground, a job behind the prompt and an exec session, and leaves idle shells out', async () => {
    const { core, backend, shell, shellProgram } = await setup();
    const make = async (params: Record<string, unknown> = {}) => {
      const { id } = (await core.dispatch('session.create', { workspace: shell.workspace, ...params })) as Session;
      await core.host.get(id)!.whenSpawned();
      return { id, program: backend.last() };
    };
    expect(await core.programsToLose()).toEqual(new Map());
    const [front, behind, exec, over] = [await make(), await make(), await make({ exec: 'npm run dev' }), await make()];
    front.program.foreground = 'claude';
    behind.program.background = 'build.sh';
    over.program.foreground = 'vim';
    await over.program.exit(0);
    expect([...(await core.programsToLose())]).toEqual([[front.id, 'claude'], [behind.id, 'build.sh'], [exec.id, 'npm']]);
    // The close question does not ask for a job.
    expect([...(await core.runningPrograms([shell.id, behind.id]))]).toEqual([]);
    // A loop that only the shell works on.
    await shellProgram.run('while :; do :; done', '/w');
    // Windows tells no foreground, so there the line gives the name (a cmdlet has no process either).
    expect((await core.programsToLose()).get(shell.id)).toBe(process.platform === 'win32' ? 'while' : '');
    await shellProgram.endLine();
    expect((await core.programsToLose()).has(shell.id)).toBe(false);
  });

  it('names what the line of an exec session really runs, not a command of its shell', async () => {
    const { core, backend, shell } = await setup();
    const { id } = (await core.dispatch('session.create', { workspace: shell.workspace, exec: 'cd /tmp && node server.js' })) as Session;
    // Being started, or only its shell works: something runs, without a name.
    expect((await core.programsToLose()).get(id)).toBe('');
    await core.host.get(id)!.whenSpawned();
    const program = backend.last();
    expect((await core.programsToLose()).get(id)).toBe('');
    program.background = 'node';
    expect((await core.programsToLose()).get(id)).toBe('node');
    // Nobody can tell, or not in time.
    program.background = undefined;
    expect((await core.programsToLose()).get(id)).toBeNull();
    program.background = () => new Promise(() => {});
    expect((await core.programsToLose(20)).get(id)).toBeNull();
    await program.exit(0);
    expect(await core.programsToLose()).toEqual(new Map());
  });

  it('says so where nobody can tell: no process table, an error, no answer in time, a lost connection', async () => {
    const { core, backend, shell, shellProgram } = await setup();
    shellProgram.background = undefined;
    expect([...(await core.programsToLose())]).toEqual([[shell.id, null]]);
    shellProgram.background = () => Promise.reject(new Error('no table'));
    expect([...(await core.programsToLose())]).toEqual([[shell.id, null]]);
    shellProgram.background = () => new Promise(() => {});
    const other = (await core.dispatch('session.create', { workspace: shell.workspace })) as Session;
    backend.last().foreground = 'claude';
    const started = performance.now();
    expect([...(await core.programsToLose(50))]).toEqual([[shell.id, null], [other.id, 'claude']]);
    expect(performance.now() - started).toBeLessThan(1000);
    shellProgram.background = null;
    let answer!: () => void;
    backend.slow.set(shell.id, new Promise((resolve) => (answer = resolve)));
    await shellProgram.loseConnection();
    expect((await core.programsToLose()).get(shell.id)).toBeNull();
    answer();
  });

  it('asks again for a session that was made meanwhile, and leaves out one that ended', async () => {
    const { core, backend, shell, shellProgram } = await setup();
    let other: Session | undefined;
    shellProgram.background = async () => {
      if (!other) {
        other = (await core.dispatch('session.create', { workspace: shell.workspace, exec: 'claude' })) as Session;
        await core.host.get(other.id)!.whenSpawned();
        await shellProgram.exit(0);
      }
      return 'make';
    };
    expect([...(await core.programsToLose())]).toEqual([[other!.id, 'claude']]);
    expect(backend.started).toHaveLength(2);
  });

  it('is not a protocol method', async () => {
    const { core } = await setup();
    await expect(core.dispatch('session.programsToLose')).rejects.toMatchObject({ code: 'invalid_params' });
  });
});

describe('MINDAL_RUN_ID', () => {
  it('is a random hex id of its own for every start of a program', async () => {
    const first = await setup();
    const other = (await first.core.dispatch('session.create', { workspace: first.shell.workspace })) as Session;
    const runIdOf = (program: { start: SessionStart }): string => {
      expect(program.start.env!.MINDAL_RUN_ID).toBe(program.start.runId);
      return program.start.runId!;
    };
    const ids = [runIdOf(first.shellProgram), runIdOf(first.backend.last())];
    expect(first.core.host.get(other.id)!.runId).toBe(ids[1]);
    await cores.pop()!.shutdown();
    ids.push(runIdOf((await setup({}, join(first.root, 'data'))).shellProgram));
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(ids).size).toBe(3);
  });
});
