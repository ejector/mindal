// Overlays (`overlays.ts`) over a core with a fake backend: what opens and closes them, what they
// leave alone in the session they cover, and that no way to quit, or to be killed, leaves one
// behind. With real programs: tests/integration/overlays.test.ts.
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Overlays } from '../../src/core/overlays';
import type { EventMessage, Overlay, OverlayEnd, SessionId } from '../../src/core/protocol';
import type { FakeProcess } from '../fake-backend';
import { Machine, removeMachines, turn } from '../machine';

afterEach(async () => {
  vi.restoreAllMocks();
  await removeMachines();
});

const LINE = /\[Program exited \(code (\d+)\)\. Press any key to close\]/;

async function started(settings = ''): Promise<Machine> {
  const machine = new Machine(settings);
  await machine.start();
  return machine;
}

/** Opens an overlay over the first session, or another one, and waits until its program runs. */
async function cover(machine: Machine, params: Record<string, unknown> = {}): Promise<{ session: SessionId; overlay: Overlay; program: FakeProcess }> {
  const session = (params.session as SessionId | undefined) ?? machine.first().id;
  const { overlay } = await machine.call('overlay.open', { command: 'lazygit', session, ...params });
  await machine.core.host.get(overlay!.id)!.whenSpawned();
  return { session, overlay: overlay!, program: programOf(machine, overlay!.id)! };
}

const programOf = (machine: Machine, id: string): FakeProcess | undefined => machine.backend.processOf(id);
const textOf = (machine: Machine, id: string): Promise<string> => machine.core.host.get(id)!.readText();
/** The processes of overlays that are still there. */
const left = (machine: Machine): string[] => machine.backend.started.filter((p) => p.id.startsWith('ov_') && !p.ended).map((p) => p.id);

/** `overlay.open` with `block`: its overlay, and how it ends. */
async function block(machine: Machine, command = 'make'): Promise<{ overlay: Overlay; program: FakeProcess; end: Promise<OverlayEnd> }> {
  const { id } = machine.first();
  const end = machine.call<OverlayEnd>('overlay.open', { session: id, command, block: true });
  end.catch(() => {});
  const overlay = machine.get(id).overlay!;
  await machine.core.host.get(overlay.id)!.whenSpawned();
  return { overlay, program: programOf(machine, overlay.id)!, end };
}

describe('overlay.open', () => {
  it('runs a command line over a session: in its folder, at its size, with its session ID and a run ID of its own', async () => {
    const machine = await started();
    const folder = join(machine.home, 'work');
    mkdirSync(folder);
    // Its present folder, which the shell reports. The machine is a POSIX one, which takes no
    // Windows folder from a report: there the session starts in it.
    const { id, program } = process.platform === 'win32' ? await machine.open({ cwd: folder }) : machine.first();
    if (process.platform !== 'win32') await program.run('ls', folder);
    const sessions = machine.core.model.listSessions().map((s) => s.id);
    machine.core.host.get(id)!.resize(91, 17);
    // What is sent to a process reaches it a little later.
    await vi.waitFor(() => expect(program.sizes).toEqual([[91, 17]]));
    const events: EventMessage[] = [];
    machine.core.model.subscribe((event) => events.push(event));

    const session = await machine.call('overlay.open', { session: id, command: 'lazygit --all', name: 'Lazygit' });
    expect(session).toMatchObject({ id, overlay: { command: 'lazygit --all', name: 'Lazygit', wait: false, state: 'running', exitCode: null } });
    expect(session.overlay!.id).toMatch(/^ov_[0-9a-z]+$/);
    expect(events).toEqual([{ event: 'session.overlay', data: session }]);
    await machine.core.host.get(session.overlay!.id)!.whenSpawned();
    const { start } = programOf(machine, session.overlay!.id)!;
    expect(start).toMatchObject({ program: '/bin/sh', cwd: folder, cols: 91, rows: 17 });
    expect(start.args![1]).toMatch(/exec lazygit --all$/);
    expect(start.env).toMatchObject({ MINDAL_SESSION_ID: id, MINDAL_WORKSPACE_ID: session.workspace });
    expect(start.env!.MINDAL_RUN_ID).not.toBe(program.start.env!.MINDAL_RUN_ID);
    // It is no session, and the terminal under it keeps its size.
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual(sessions);
    expect(program.sizes).toEqual([[91, 17]]);
  });

  it('takes a folder, and finds the session by name in its workspace', async () => {
    const machine = await started();
    const { id } = await machine.open({ name: 'worker' });
    const { program } = await cover(machine, { session: 'worker', workspace: 'default', cwd: machine.root });
    expect(program.start).toMatchObject({ cwd: machine.root, env: { MINDAL_SESSION_ID: id } });
  });

  it('refuses what makes no sense, and opens nothing then', async () => {
    const machine = await started();
    const session = machine.first().id;
    const open = (params: Record<string, unknown>) => machine.call('overlay.open', { session, command: 'x', ...params });
    await expect(open({ command: ' ' })).rejects.toMatchObject({ code: 'invalid_params', message: 'command is required' });
    await expect(open({ cwd: 'sub' })).rejects.toMatchObject({ code: 'invalid_params' });
    const file = join(machine.root, 'a file');
    writeFileSync(file, '');
    for (const cwd of [join(machine.root, 'nosuchfolder'), file]) {
      await expect(open({ cwd })).rejects.toMatchObject({ code: 'invalid_params', message: `cwd is not an existing folder: ${cwd}` });
      await expect(open({ cwd, block: true })).rejects.toMatchObject({ code: 'invalid_params' });
    }
    await expect(open({ wait: 'yes' })).rejects.toMatchObject({ code: 'invalid_params', message: 'wait must be true or false' });
    for (const block of ['true', 1]) {
      await expect(open({ block })).rejects.toMatchObject({ code: 'invalid_params', message: 'block must be true or false' });
    }
    await expect(open({ wait: true, block: true })).rejects.toMatchObject({ code: 'invalid_params', message: 'Give either wait or block, not both' });
    await expect(open({ session: 's_zzzz' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(open({ session: 's_zzzz', block: true })).rejects.toMatchObject({ code: 'not_found' });
    expect(machine.get(session).overlay).toBeNull();
    expect(left(machine)).toEqual([]);
  });

  it("starts in the home folder with a notice when the session's own folder is gone", async () => {
    const machine = await started();
    const gone = join(machine.root, 'gone');
    mkdirSync(gone);
    const { id } = await machine.open({ cwd: gone });
    rmdirSync(gone);
    const { overlay, program } = await cover(machine, { session: id });
    expect(program.start.cwd).toBe(machine.home);
    expect(await textOf(machine, overlay.id)).toContain('no longer exists');
  });

  it('is refused over one that runs, and replaces one that waits for a key', async () => {
    const machine = await started();
    const { session, overlay, program } = await cover(machine, { wait: true, command: 'npm test' });
    await expect(machine.call('overlay.open', { session, command: 'y' })).rejects.toMatchObject({
      code: 'busy',
      message: `Session ${session} has an overlay already: npm test`,
    });
    // Another session has its own.
    const other = await machine.open();
    await cover(machine, { session: other.id });

    await program.exit(1);
    expect(machine.get(session).overlay!.state).toBe('exited');
    const next = await cover(machine, { session });
    expect(next.overlay.id).not.toBe(overlay.id);
    expect(next.overlay.state).toBe('running');
    await vi.waitFor(() => expect(program.ended).toBe(true));
    // A key press that was meant for the first one closes nothing.
    await machine.call('overlay.close', { session, overlay: overlay.id });
    expect(machine.get(session).overlay!.id).toBe(next.overlay.id);
  });
});

describe('the end of its program', () => {
  it('closes the overlay, and the session under it goes on', async () => {
    const machine = await started();
    const { session, overlay, program } = await cover(machine);
    await program.output('bye\r\n');
    await program.exit(3);
    expect(machine.get(session)).toMatchObject({ overlay: null, state: 'running' });
    expect(machine.core.host.get(overlay.id)).toBeUndefined();
    await vi.waitFor(() => expect(program.ended).toBe(true));
    expect(program.printed).toEqual([]);
  });

  it('is shown with `wait` until a key closes it', async () => {
    const machine = await started();
    const { session, overlay, program } = await cover(machine, { wait: true });
    await program.output('all green\r\n');
    await program.exit(0);
    expect(machine.get(session).overlay).toEqual({ ...overlay, state: 'exited', exitCode: 0 });
    expect(await textOf(machine, overlay.id)).toBe('all green\n\n[Program exited (code 0). Press any key to close]');
    expect(await machine.call('overlay.close', { session, overlay: overlay.id })).toMatchObject({ id: session, overlay: null });
    await vi.waitFor(() => expect(program.ended).toBe(true));
  });

  it.each([126, 127])('is shown without `wait` when it ended with %i at once: it never ran', async (code) => {
    const machine = await started();
    const { session, overlay, program } = await cover(machine, { command: 'lazygti' });
    await program.output('mindal: command not found: lazygti\r\n');
    await program.exit(code);
    expect(machine.get(session).overlay).toMatchObject({ state: 'exited', exitCode: code, wait: false });
    expect(await textOf(machine, overlay.id)).toMatch(/^mindal: command not found: lazygti\n\n\[Program exited/);
  });

  it('closes a shell that ends with 127 after the user typed into it, but not after a report of its mouse', async () => {
    const machine = await started();
    const { session, overlay, program } = await cover(machine, { command: 'bash' });
    machine.core.host.get(overlay.id)!.input('nosuch\rexit\r', true);
    await program.exit(127);
    expect(machine.get(session).overlay).toBeNull();
    const second = await cover(machine, { command: 'bash' });
    machine.core.host.get(second.overlay.id)!.input('\x1b[I');
    await second.program.exit(127);
    expect(machine.get(session).overlay!.state).toBe('exited');
  });

  it('is shown when its program or its process could not be started', async () => {
    const machine = await started();
    const { id } = machine.first();
    machine.backend.programError = 'out of memory';
    const { overlay } = await cover(machine);
    expect(machine.get(id).overlay).toMatchObject({ state: 'exited', exitCode: 1 });
    expect(await textOf(machine, overlay.id)).toMatch(/failed to start lazygit: out of memory\n\n\[Program exited \(code 1\)/);

    machine.backend.startError = new Error('no such file');
    const again = (await machine.call('overlay.open', { session: id, command: 'lazygit' })).overlay!;
    await vi.waitFor(() => expect(machine.get(id).overlay).toMatchObject({ id: again.id, state: 'exited' }));
    expect(await textOf(machine, again.id)).toMatch(/no such file\n\n\[Program exited \(code 1\)/);
    await machine.call('overlay.close', { session: id });
    expect(machine.get(id).overlay).toBeNull();
  });

  it('is not known when its process cannot be used any more: with `wait` it says so, and closing it ends the program', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const machine = await started();
    const { session, overlay, program } = await cover(machine, { wait: true });
    machine.backend.silent.add(overlay.id);
    await program.loseConnection();
    await vi.waitFor(() => expect(machine.get(session).overlay).toMatchObject({ state: 'exited', exitCode: null }));
    expect(await textOf(machine, overlay.id)).toMatch(/does not answer\. Its program may still be running; closing this ends it\.\n\n?\[Program lost\. Press any key to close\]$/);
    expect(program.ended).toBe(false);
    await machine.call('overlay.close', { session });
    await vi.waitFor(() => expect(program.ended).toBe(true));

    const second = await cover(machine);
    machine.backend.silent.add(second.overlay.id);
    await second.program.loseConnection();
    await vi.waitFor(() => expect(machine.get(session).overlay).toBeNull());
    await vi.waitFor(() => expect(second.program.ended).toBe(true));
  });

  it('is not known when its process dies: with `wait` it says so, else the overlay closes, and `block` counts it as closed', async () => {
    const machine = await started();
    const { session, overlay, program } = await cover(machine, { wait: true });
    await program.die();
    await vi.waitFor(() => expect(machine.get(session).overlay).toMatchObject({ state: 'exited', exitCode: null }));
    expect(await textOf(machine, overlay.id)).toMatch(/its process ended unexpectedly\n\n?\[Program lost\. Press any key to close\]$/);
    await machine.call('overlay.close', { session });

    await (await cover(machine)).program.die();
    await vi.waitFor(() => expect(machine.get(session).overlay).toBeNull());

    const blocked = await block(machine);
    await blocked.program.die();
    expect(await blocked.end).toEqual({ exitCode: null, closed: true });
    expect(machine.get(session)).toMatchObject({ overlay: null, state: 'running' });
  });
});

describe('overlay.open with `block`', () => {
  it.each([0, 5, 127])('answers with the code %i of its program, and closes the overlay', async (code) => {
    const machine = await started();
    const { program, end } = await block(machine);
    await program.exit(code);
    expect(await end).toEqual({ exitCode: code, closed: false });
    expect(machine.first().program.isRunning).toBe(true);
    expect(machine.get(machine.first().id).overlay).toBeNull();
  });

  it('says that the overlay was closed before: by itself, or with its session', async () => {
    const machine = await started();
    const first = await block(machine);
    await machine.call('overlay.close', { session: machine.first().id });
    expect(await first.end).toEqual({ exitCode: null, closed: true });
    const second = await block(machine);
    await machine.call('session.close', { session: machine.first().id });
    expect(await second.end).toEqual({ exitCode: null, closed: true });
  });

  it('goes on without a waiter that gives up, as an overlay that nobody waits for', async () => {
    const machine = await started();
    const { id } = machine.first();
    const overlays = new Overlays(machine.core.model, machine.core.host, () => false);
    const left = new AbortController();
    const end = overlays.openAndWait({ session: id, command: 'lazygti' }, left.signal);
    const { overlay } = machine.get(id);
    await machine.core.host.get(overlay!.id)!.whenSpawned();
    left.abort(new Error('gone'));
    await expect(end).rejects.toThrow('gone');
    expect(machine.get(id).overlay).toEqual(overlay);
    await programOf(machine, overlay!.id)!.exit(127);
    expect(machine.get(id).overlay).toMatchObject({ state: 'exited', exitCode: 127 });
    overlays.end();
  });

  it('fails when Mindal quits', async () => {
    const machine = await started();
    const { end } = await block(machine);
    await machine.quit('leave');
    await expect(end).rejects.toMatchObject({ code: 'internal', message: 'Mindal is shutting down' });
  });
});

describe('overlay.close', () => {
  it('ends the program with everything it started, also one that ignores a hangup', async () => {
    const machine = await started();
    const { session, program } = await cover(machine);
    program.ignoresSignals = true;
    expect(await machine.call('overlay.close', { session })).toMatchObject({ id: session, overlay: null, state: 'running' });
    await vi.waitFor(() => expect(program.ended).toBe(true));
    expect(program.signals).toEqual(['SIGHUP', 'SIGKILL']);
  });

  it('never starts a program that was still waiting to be started', async () => {
    const machine = new Machine();
    let ready!: (env: Record<string, string>) => void;
    await machine.start({ loginEnv: new Promise((resolve) => (ready = resolve)) });
    const { id } = machine.first();
    await machine.call('overlay.open', { session: id, command: 'x' });
    await machine.call('overlay.close', { session: id });
    ready({});
    await turn();
    expect(machine.backend.started).toHaveLength(1);
  });

  it('succeeds without an overlay, and says nothing', async () => {
    const machine = await started();
    const events: EventMessage[] = [];
    machine.core.model.subscribe((event) => events.push(event));
    expect(await machine.call('overlay.close', { session: machine.first().id })).toMatchObject({ overlay: null });
    expect(events).toEqual([]);
  });

  it('comes with the close of the session or its workspace, and a reopened session has none', async () => {
    const machine = await started();
    const one = await machine.open();
    const { program } = await cover(machine, { session: one.id });
    const closed = await machine.call('session.close', { session: one.id });
    expect(closed.overlay).toBeNull();
    await vi.waitFor(() => expect(program.ended).toBe(true));
    expect((await machine.call('session.reopen', { session: one.id })).overlay).toBeNull();

    const { id: workspace } = await machine.call<{ id: string }>('workspace.create', { name: 'other', cwd: machine.home });
    const two = await machine.open({ workspace });
    await cover(machine, { session: two.id });
    await machine.call('workspace.close', { workspace });
    await vi.waitFor(() => expect(left(machine)).toEqual([]));
  });
});

describe('the session under an overlay', () => {
  it('keeps its title, folder, marks, note, status, bar and Claude session, whatever the overlay prints and reports', async () => {
    const machine = await started('restore:\n  enabled: true\n');
    const { id, program: shell } = machine.first();
    await shell.run('claude', machine.home);
    await shell.output('\x1b]0;under\x07');
    await turn();
    const before = [machine.get(id), shell.note, machine.core.model.restoreLineOf(id)];

    const { overlay, program } = await cover(machine, { command: 'bash', wait: true });
    await program.run('claude --resume aaaaaaaa-1111-4111-8111-111111111111', '/elsewhere');
    await program.output('\x1b]0;over\x07');
    const report = { session: id, runId: program.start.env!.MINDAL_RUN_ID };
    expect(await machine.call('session.setStatus', { ...report, state: 'done' })).toEqual({ skipped: true });
    expect(await machine.call('session.setBar', { ...report, items: [{ type: 'text', text: 'x' }], claudeSession: 'aaaaaaaa-1111-4111-8111-111111111111' })).toEqual({ skipped: true });
    await program.endLine(0);
    await program.exit(9);
    await machine.core.saveSnapshots();
    await turn();
    expect([{ ...machine.get(id), overlay: null }, shell.note, machine.core.model.restoreLineOf(id)]).toEqual(before);
    expect(machine.core.model.claudeSessionOf(id)).toBeNull();
    expect(shell.written).toEqual([]);
    expect(await machine.read(id)).not.toMatch(LINE);
    expect(existsSync(join(machine.dataDir, 'history', `${overlay.id}.snap`))).toBe(false);
  });

  it('may have exited, and its own end leaves the overlay alone', async () => {
    const machine = await started();
    const { session, program } = await cover(machine);
    await machine.first().program.exit(0);
    expect(machine.get(session)).toMatchObject({ state: 'exited', overlay: { state: 'running' } });
    await program.exit(0);
    expect((await cover(machine)).program.isRunning).toBe(true);
  });
});

describe('Mindal', () => {
  it('never saves an overlay, nor counts its program as one that a quit would lose', async () => {
    const machine = await started();
    const { overlay } = await cover(machine);
    machine.core.persistence.saveNow();
    expect(readFileSync(machine.statePath, 'utf8')).not.toContain(overlay.id);
    expect(machine.saved().sessions[0]).not.toHaveProperty('overlay');
    expect([...(await machine.core.programsToLose())]).toEqual([]);
  });

  it.each(['leave', 'stop', 'leaveFound'] as const)('ends every overlay when it quits (%s)', async (how) => {
    const machine = await started();
    const { program: under } = machine.first();
    const { program } = await cover(machine);
    program.ignoresSignals = true;
    const waiting = await cover(machine, { session: (await machine.open()).id, wait: true });
    await waiting.program.exit(0);
    await machine.quit(how);
    expect(left(machine)).toEqual([]);
    expect(program.signals).toContain('SIGKILL');
    expect(under.isRunning).toBe(how === 'leave');
  });

  it('opens none once it quits', async () => {
    const machine = await started();
    const { id } = machine.first();
    const quit = machine.quit('leave');
    await expect(machine.call('overlay.open', { session: id, command: 'x' })).rejects.toMatchObject({ message: 'Mindal is shutting down' });
    await quit;
  });

  it('ends what a killed Mindal left of its overlays at the next start, also one that does not answer, and shows no session for them', async () => {
    const machine = await started();
    const { program } = await cover(machine);
    const other = await machine.open();
    const silent = await cover(machine, { session: other.id, wait: true });
    machine.backend.silent.add(silent.overlay.id);
    const history = join(machine.dataDir, 'history');
    mkdirSync(history, { recursive: true });
    writeFileSync(join(history, `${silent.overlay.id}.snap`), 'old');
    const ids = machine.core.model.listSessions().map((s) => s.id);

    await machine.restart();
    await vi.waitFor(() => expect(left(machine)).toEqual([]));
    expect(program.signals[0]).toBe('SIGHUP');
    expect(machine.core.model.listSessions().map((s) => [s.id, s.state, s.overlay])).toEqual(ids.map((id) => [id, 'running', null]));
    expect(existsSync(join(history, `${silent.overlay.id}.snap`))).toBe(false);
    // The sessions can be covered again.
    expect((await cover(machine)).program.isRunning).toBe(true);
  });
});
