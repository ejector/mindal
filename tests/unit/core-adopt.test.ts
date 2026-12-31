// Sessions that go on after Mindal is gone, over a core with a fake backend: a second core on the
// same data folder and the same processes takes them on as they are. The same with real processes is
// in `tests/integration/live-sessions.test.ts`.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForSession } from '../../src/core/api-server';
import type { Core } from '../../src/core/core';
import type { ClosedSession, ModelState } from '../../src/core/model';
import type { EventMessage, Session, SessionId, Workspace } from '../../src/core/protocol';
import type { FakeProcess } from '../fake-backend';
import { Machine, removeMachines, turn } from '../machine';

const CLAUDE_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const RESTORE_ON = 'restore:\n  enabled: true\n';
const RESTORE_NPM = 'restore:\n  enabled: true\n  commands: [claude, npm]\n';
const EXITED_LINE = /\[Session exited \(code \d+\)\]/g;

afterEach(async () => {
  vi.restoreAllMocks();
  await removeMachines();
});

/** What everybody sees of a session, without what a session's end changes. */
const shown = (machine: Machine, id: SessionId): Session => machine.get(id);

describe('a session whose process went on without Mindal', () => {
  it('is shown as it was: screen, title, folder, status, message, bar, lock, split and running command', async () => {
    const machine = new Machine(RESTORE_ON);
    await machine.start();
    const first = machine.first();
    const helper = await machine.open({ owner: first.id, parent: first.id, name: 'helper' });
    await machine.open({ splitOf: first.id, name: 'pane' });
    await helper.program.run('claude --model opus "task"', '/w');
    await helper.program.output('\x1b]0;the title\x07some output\r\n');
    const report = { session: helper.id, runId: machine.core.host.get(helper.id)!.runId };
    await machine.call('session.setStatus', { ...report, state: 'done', msg: 'tests pass' });
    await machine.call('session.setBar', { ...report, items: [{ type: 'text', text: 'Max' }], memo: { limits: [1] }, claudeSession: CLAUDE_ID });
    const before = [first.id, helper.id].map((id) => shown(machine, id));
    const text = await machine.read(helper.id);
    const started = machine.backend.started.length;

    const core = await machine.restart();
    expect([first.id, helper.id].map((id) => shown(machine, id))).toEqual(before);
    expect(before[1]).toMatchObject({ title: 'the title', cwd: '/w', userInput: 'locked', status: { state: 'done', msg: 'tests pass' } });
    expect(before[0]!.split).not.toBeNull();
    expect(await machine.read(helper.id)).toBe(text);
    // Nothing was started or typed, and no line of Mindal's was added.
    await core.whenRestored();
    expect(machine.backend.started).toHaveLength(started);
    expect([helper.program.written, helper.program.printed]).toEqual([[], []]);
    // An agent that waits for what was reported before gets it at once, and its reports are taken.
    expect(await waitForSession(core.model, { session: helper.id, statuses: ['done'] })).toEqual({ status: 'done' });
    expect(await machine.call('session.getBar', report)).toEqual({ items: [{ type: 'text', text: 'Max' }], memo: { limits: [1] } });
    await machine.call('session.setStatus', { ...report, state: 'working' });
    expect(machine.get(helper.id).status.state).toBe('working');
    // The line still runs: it is what a restart types again, until it ends.
    helper.program.foreground = undefined;
    expect(await core.runningPrograms([helper.id])).toEqual(new Map([[helper.id, '']]));
    expect(machine.core.model.restoreLineOf(helper.id)?.line).toBe('claude --model opus "task"');
    expect(machine.core.model.claudeSessionOf(helper.id)).toBe(CLAUDE_ID);
    await helper.program.endLine(0);
    expect(machine.core.model.restoreLineOf(helper.id)).toBeNull();
    // It takes input at once.
    await machine.call('session.write', { session: helper.id, text: 'ls' });
    expect(helper.program.written).toEqual(['ls']);
  });

  it('catches up with what happened meanwhile, and shows an exit from that time once', async () => {
    const machine = new Machine(RESTORE_ON);
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open();
    await other.program.run('claude', '/w');
    await machine.restart();
    expect(machine.core.model.restoreLineOf(other.id)?.line).toBe('claude');
    machine.kill();
    await program.output('last words\x1b]0;last title\x07\r\n');
    await program.exit(3);
    await other.program.endLine(0);
    await other.program.run('vim', '/elsewhere');
    await machine.start();
    expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: 3, title: 'last title' });
    expect(machine.get(other.id)).toMatchObject({ state: 'running', cwd: '/elsewhere' });
    expect(machine.core.model.restoreLineOf(other.id)).toBeNull();
    expect(await waitForSession(machine.core.model, { session: id, exit: true })).toEqual({ exitCode: 3 });
    expect(await machine.read(id)).toMatch(/last words\n\n\[Session exited \(code 3\)\]$/);
    // And again: it is shown already.
    const events: EventMessage[] = [];
    await machine.restart();
    machine.core.model.subscribe((event) => events.push(event));
    await turn();
    expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: 3, title: 'last title' });
    expect((await machine.read(id)).match(EXITED_LINE)).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('keeps the status that the user has seen apart from the one that was reported', async () => {
    const machine = new Machine();
    await machine.start();
    const { id } = machine.first();
    await machine.call('session.setStatus', { session: id, state: 'done' });
    await machine.call('session.markSeen', { session: id });
    const core = await machine.restart();
    expect(machine.get(id).status.state).toBe('idle');
    expect(await waitForSession(core.model, { session: id, statuses: ['done'] })).toEqual({ status: 'done' });
    // The next input of an agent makes it old, after a restart too.
    await machine.call('session.press', { session: id, key: 'enter' });
    expect((await machine.restart()).model.getReported(id)).toBeNull();
  });

  it('keeps the size that the window gave it', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    machine.core.host.get(id)!.resize(77, 22);
    const core = await machine.restart();
    const hosted = core.host.get(id)!;
    expect([hosted.cols, hosted.rows, program.sizes]).toEqual([77, 22, [[77, 22]]]);
  });

  it('resets a session that showed a background Claude session when its command ends', async () => {
    const machine = new Machine();
    const job = 'abcdef01';
    const start = (): Promise<Core> => {
      const table = async () => machine.backend.started.map((p, i) => ({ pid: 9000 + i, ppid: p.programPid!, commandLine: `claude attach ${job}` }));
      return machine.start({ processTable: { read: table, readFresh: table, clear: () => {} } });
    };
    await start();
    const { id, program } = machine.first();
    await program.run(`claude attach ${job}`, '/w');
    program.foreground = 'claude';
    expect(await machine.call('session.route', { background: true, jobId: job })).toEqual({ sessions: [id] });
    await machine.call('session.setStatus', { session: id, background: true, jobId: job, state: 'working' });
    await turn();
    machine.kill();
    await start();
    expect(machine.get(id).status.state).toBe('working');
    // Its reports still count without another question for its sessions.
    await machine.call('session.setStatus', { session: id, background: true, jobId: job, state: 'blocked' });
    expect(machine.get(id).status.state).toBe('blocked');
    await program.endLine(0);
    expect(machine.get(id).status.state).toBe('idle');
  });

  it('goes on beside a session whose process died, which is restored', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const dead = await machine.open();
    await dead.program.output('old output\r\n');
    await machine.core.saveSnapshots();
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(2));
    machine.kill();
    await dead.program.die();
    await machine.start();
    await machine.core.host.get(dead.id)!.whenSpawned();
    expect(await machine.read(dead.id)).toMatch(/^old output\n\n── restarted · /);
    expect(machine.backend.processOf(dead.id)).not.toBe(dead.program);
    expect([machine.backend.processOf(id), program.printed]).toEqual([program, []]);
  });

  it('leaves nothing of its title to the new shell when it died', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    await program.output('\x1b]0;vim notes.txt\x07');
    machine.core.persistence.saveNow();
    expect(machine.savedSession(id)!.title).toBe('vim notes.txt');
    await machine.crash();
    await machine.start();
    await machine.core.host.get(id)!.whenSpawned();
    expect(machine.get(id)).toMatchObject({ state: 'running', title: '' });
  });

  it('is not asked for its screen while nobody shows it, and its output goes on after some was dropped', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const asked = vi.spyOn(program, 'window');
    const core = await machine.restart();
    const hosted = core.host.get(id)!;
    await program.loseConnection();
    expect(await machine.read(id)).toBe('');
    expect(asked).not.toHaveBeenCalled();
    await program.dropOutput();
    const chunks: string[] = [];
    hosted.onOutput((data) => chunks.push(data));
    await machine.read(id);
    await program.output('goes on');
    expect([asked.mock.calls.length, chunks]).toEqual([1, ['goes on']]);
  });

  it('that had ended stays as it is, also when it was restored without a program', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    await program.output('output\r\n');
    await program.exit(5);
    // A quit ends its process; the next start shows it with one that has no program.
    await machine.quit();
    await machine.start();
    const text = await machine.read(id);
    expect(text).toMatch(/Session exited: the app was restarted$/);
    await machine.restart();
    expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: 5 });
    expect(await machine.read(id)).toBe(text);
  });
});

describe('a saved line that is not typed yet when Mindal goes', () => {
  /** A machine whose session ran `npm run dev` when the computer went down; its new shell has not shown a prompt. */
  const restored = async (settings = RESTORE_NPM): Promise<{ machine: Machine; id: SessionId; program: FakeProcess }> => {
    const machine = new Machine(settings);
    await machine.start();
    const { id, program } = machine.first();
    await program.run('npm run dev', '/w');
    await vi.waitFor(() => expect(machine.savedSession(id)?.restoreLine?.line).toBe('npm run dev'));
    await machine.crash();
    await machine.start();
    await machine.core.host.get(id)!.whenSpawned();
    await turn();
    return { machine, id, program: machine.backend.processOf(id)! };
  };

  for (const how of ['a signal', 'a crash']) {
    it(`is typed by the next one, once (${how})`, async () => {
      const { machine, id, program } = await restored();
      if (how === 'a signal') await machine.quit('leave');
      else machine.kill();
      await machine.start();
      expect(machine.core.model.restoreLineOf(id)?.line).toBe('npm run dev');
      await program.prompt();
      expect(await machine.typed(id)).toBe('npm run dev\r');
      // The shell has not said that it runs. It is with the process that nothing waits any more.
      machine.kill();
      await machine.start();
      expect(machine.core.model.restoreLineOf(id)).toBeNull();
      expect(await machine.typed(id)).toBe('npm run dev\r');
      expect(machine.backend.processOf(id)).toBe(program);
    });
  }

  it('is not typed again when Mindal is killed while it types', async () => {
    const { machine, id, program } = await restored();
    const { input } = program;
    program.input = (data) => {
      input.call(program, data);
      machine.kill();
    };
    await program.prompt();
    await vi.waitFor(() => expect(program.written).toEqual(['npm run dev']));
    program.input = input;
    await machine.start();
    expect(await machine.typed(id)).toBe('npm run dev');
    expect(machine.core.model.restoreLineOf(id)).toBeNull();
  });

  it('is typed when the prompt came while Mindal was away', async () => {
    const { machine, id, program } = await restored();
    machine.kill();
    await program.prompt();
    await machine.start();
    expect(await machine.typed(id)).toBe('npm run dev\r');
    await program.run('npm run dev', '/w');
    await machine.restart();
    expect(machine.core.model.restoreLineOf(id)?.line).toBe('npm run dev');
    expect(await machine.typed(id)).toBe('npm run dev\r');
  });

  it('is typed when the state was lost too', async () => {
    const { machine, id, program } = await restored();
    machine.kill();
    rmSync(machine.statePath);
    await machine.start();
    await program.prompt();
    expect(await machine.typed(id)).toBe('npm run dev\r');
  });

  it('is not typed when a line ran meanwhile, or a program runs', async () => {
    const ran = await restored();
    ran.machine.kill();
    await ran.program.run('make', '/w');
    await ran.program.endLine(0);
    await ran.machine.start();
    expect(await ran.machine.typed(ran.id)).toBe('');
    expect(ran.machine.core.model.restoreLineOf(ran.id)).toBeNull();

    const running = await restored();
    running.machine.kill();
    await running.program.prompt();
    running.program.foreground = 'vim';
    await running.machine.start();
    expect(await running.machine.typed(running.id)).toBe('');
    expect(running.machine.core.model.restoreLineOf(running.id)).toBeNull();
  });

  it('is not typed after restore was turned off', async () => {
    const { machine, id, program } = await restored();
    machine.kill();
    await program.prompt();
    writeFileSync(join(machine.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    await machine.start();
    expect(await machine.typed(id)).toBe('');
    expect(machine.savedSession(id)).not.toHaveProperty('restoreLine');
  });

  it('waits as long as the settings cannot be read, and is not typed onto what was typed since', async () => {
    const broken = 'restore: [\n';
    for (const by of ['nobody', 'the user', 'an agent']) {
      const { machine, id, program } = await restored();
      machine.kill();
      writeFileSync(join(machine.dataDir, 'settings.yaml'), broken);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await machine.start();
      await program.prompt();
      await machine.core.host.get(id)!.whenReady(1000, true);
      expect(await machine.typed(id)).toBe('');
      if (by === 'the user') machine.core.host.get(id)!.input('l', true);
      if (by === 'an agent') await machine.call('session.write', { session: id, text: 'l' });
      await turn();
      machine.kill();
      writeFileSync(join(machine.dataDir, 'settings.yaml'), RESTORE_NPM);
      await machine.start();
      expect(await machine.typed(id), by).toBe(by === 'nobody' ? 'npm run dev\r' : 'l');
    }
  });

  it('of a reopened Claude session is typed by the next one, once', async () => {
    const machine = new Machine();
    const claudeConfigDir = join(machine.root, 'claude');
    mkdirSync(join(claudeConfigDir, 'projects', '-w'), { recursive: true });
    writeFileSync(join(claudeConfigDir, 'projects', '-w', `${CLAUDE_ID}.jsonl`), '{}\n');
    await machine.start({ claudeConfigDir });
    const { id, program } = machine.first();
    await program.run('claude "a task"', '/w');
    await machine.call('session.setBar', { session: id, items: [], claudeSession: CLAUDE_ID });
    await machine.call('session.close', { session: id });
    await machine.call('session.reopen', { session: id });
    await machine.core.host.get(id)!.whenSpawned();
    const reopened = machine.backend.processOf(id)!;
    await turn();
    machine.kill();
    await machine.start({ claudeConfigDir });
    // It is no saved line: it is typed whatever `restore.enabled` says, and is not in the state.
    expect(machine.savedSession(id)).not.toHaveProperty('restoreLine');
    await reopened.prompt();
    expect(await machine.typed(id)).toBe(`claude --resume ${CLAUDE_ID}\r`);
    expect(machine.core.model.claudeSessionOf(id)).toBe(CLAUDE_ID);
    machine.kill();
    await machine.start({ claudeConfigDir });
    expect(await machine.typed(id)).toBe(`claude --resume ${CLAUDE_ID}\r`);
  });
});

// Also the answer Leave Running.
describe('a signal', () => {
  it('leaves the running programs, and ends the processes of the sessions that have ended', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const over = await machine.open();
    await over.program.exit(0);
    await program.output('before\r\n');
    await machine.quit('leave');
    expect([program.isRunning, program.isConnected, over.program.ended]).toEqual([true, false, true]);
    await program.output('meanwhile\r\n');
    await machine.start();
    expect(await machine.read(id)).toBe('before\nmeanwhile');
    expect(machine.get(over.id)).toMatchObject({ state: 'exited', exitCode: 0 });
  });
});

describe('a quit that is told to stop the programs', () => {
  it('does so after all when Mindal is killed before it got that far, and the sessions are restored', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const lost = await machine.open();
    await program.output('before\r\n');
    await machine.core.saveSnapshots();
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(2));
    // Its connection is being made again. The quit waits for the history of the other one.
    let answer!: () => void;
    machine.backend.slow.set(lost.id, new Promise((resolve) => (answer = resolve)));
    await lost.program.loseConnection();
    program.isSilent = true;
    await program.output('unsaved');
    void machine.core.shutdown('stop').catch(() => {});
    answer();
    // Neither a note that was about to be saved nor a later one takes it back.
    await program.run('claude', '/w');
    await turn();
    expect([program.isRunning, program.note, lost.program.note]).toEqual([true, { closing: true }, { closing: true }]);
    machine.kill();
    program.isSilent = false;
    await machine.start();
    await vi.waitFor(() => expect([program.ended, lost.program.ended]).toEqual([true, true]));
    await machine.core.host.get(id)!.whenSpawned();
    expect(machine.core.model.listSessions().map((s) => [s.id, s.state])).toEqual([[id, 'running'], [lost.id, 'running']]);
    expect(await machine.read(id)).toMatch(/before[^]*── restarted · /);
  });

  it('keeps a line that waits to be typed, also that of a reopened Claude session', async () => {
    const machine = new Machine(RESTORE_NPM);
    const claudeConfigDir = join(machine.root, 'claude');
    mkdirSync(join(claudeConfigDir, 'projects', '-w'), { recursive: true });
    writeFileSync(join(claudeConfigDir, 'projects', '-w', `${CLAUDE_ID}.jsonl`), '{}\n');
    await machine.start({ claudeConfigDir });
    const { id, program } = machine.first();
    const other = await machine.open();
    await other.program.run('npm run dev', '/w');
    await program.run('claude "a task"', '/w');
    await machine.call('session.setBar', { session: id, items: [], claudeSession: CLAUDE_ID });
    await machine.call('session.close', { session: id });
    await machine.quit();
    await machine.start({ claudeConfigDir });
    await machine.call('session.reopen', { session: id });
    for (const session of [id, other.id]) await machine.core.host.get(session)!.whenSpawned();
    await turn();
    // Their shells have not shown a prompt: nothing runs, so nobody is asked.
    expect(await machine.core.programsToLose()).toEqual(new Map());
    await machine.quit();
    await machine.start({ claudeConfigDir });
    for (const session of [id, other.id]) {
      await machine.core.host.get(session)!.whenSpawned();
      await machine.backend.processOf(session)!.prompt();
    }
    expect(await machine.typed(id)).toBe(`claude --resume ${CLAUDE_ID}\r`);
    expect(await machine.typed(other.id)).toBe('npm run dev\r');
  });
});

describe('a process that nobody wants', () => {
  it('is ended when its session was closed, or was about to be ended by a quit', async () => {
    const machine = new Machine();
    await machine.start({ host: { killGraceMs: 1_000 } });
    const { id, program } = machine.first();
    const closed = await machine.open();
    for (const p of [program, closed.program]) p.ignoresSignals = true;
    // Mindal is killed in the grace period.
    void machine.call('session.close', { session: closed.id });
    void machine.core.host.dispose();
    await vi.waitFor(() => expect(machine.saved().sessions.map((s) => s.id)).toEqual([id]));
    await turn();
    machine.kill();
    await machine.start();
    await machine.core.host.get(id)!.whenSpawned();
    await vi.waitFor(() => expect([program.ended, closed.program.ended]).toEqual([true, true]));
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual([id]);
    expect(await machine.read(id)).toMatch(/── restarted · /);
  });
});

describe('the saved state', () => {
  it('has what was asked for before the answer comes: Mindal may be killed right after it', async () => {
    const machine = new Machine();
    await machine.start({ saveDebounceMs: 60_000 });
    const { id: shell } = machine.first();
    const ids = (): string[][] => machine.saved().workspaces.map((ws) => ws.sessions);
    const { id: workspace } = await machine.call<Workspace>('workspace.create', { name: 'other', cwd: machine.home });
    expect(ids()).toEqual([[shell], []]);
    const [first, second] = [await machine.call('session.create', { workspace }), await machine.call('session.create', { workspace })].map((s) => s.id);
    expect(ids()).toEqual([[shell], [first, second]]);
    await machine.call('session.move', { session: first, to: 2 });
    expect(ids()).toEqual([[shell], [second, first]]);
    await machine.call('session.close', { session: shell });
    expect(ids()).toEqual([[], [second, first]]);
    await machine.call('session.reopen', { session: shell });
    expect(ids()).toEqual([[shell], [second, first]]);
    await machine.call('workspace.close', { workspace });
    expect(ids()).toEqual([[shell]]);
    // A disk that takes nothing holds up no answer.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(machine.core.model, 'exportState').mockImplementation(() => {
      throw new Error('no space');
    });
    await machine.call('workspace.create', { name: 'more', cwd: machine.home });
    vi.restoreAllMocks();
  });

  it('has what was made, moved or closed at once, written once for all that happens together', async () => {
    const machine = new Machine();
    await machine.start({ saveDebounceMs: 60_000 });
    const { model, persistence } = machine.core;
    const { id: shell } = machine.first();
    const saves = vi.spyOn(persistence, 'saveNow');
    const { id: workspace } = model.createWorkspace({ name: 'other', cwd: machine.home });
    const made = Array.from({ length: 20 }, () => model.createSession({ workspace }).id);
    await turn();
    expect(saves).toHaveBeenCalledTimes(1);
    model.moveSession({ session: made[0], to: 20 });
    await turn();
    expect(machine.saved().workspaces[1]!.sessions).toEqual([...made.slice(1), made[0]]);
    for (const session of made.slice(2)) model.closeSession({ session });
    await turn();
    expect(saves).toHaveBeenCalledTimes(3);
    // Everything else waits.
    model.renameSession({ session: shell, name: 'renamed' });
    await turn();
    expect(saves).toHaveBeenCalledTimes(3);
    // The histories of the closed ones are written by then.
    await machine.core.saveSnapshots();
    machine.kill();
    await machine.start();
    expect(machine.core.model.listSessions().map((s) => [s.id, s.workspace === workspace])).toEqual([[shell, false], [made[1], true], [made[0], true]]);
  });

  it('may still have a session that was closed: it does not come back while its process says so', async () => {
    const machine = new Machine();
    await machine.start({ host: { killGraceMs: 1_000 } });
    const { id } = machine.first();
    const closed = await machine.open();
    await closed.program.output('output');
    await machine.core.saveSnapshots();
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(2));
    const state = readFileSync(machine.statePath, 'utf8');
    closed.program.ignoresSignals = true;
    void machine.call('session.close', { session: closed.id });
    await turn();
    machine.kill();
    writeFileSync(machine.statePath, state);
    await machine.start();
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual([id]);
    await vi.waitFor(() => expect(closed.program.ended).toBe(true));
    // It was closed like any other.
    await machine.call('session.reopen', { session: closed.id });
    expect(await machine.read(closed.id)).toMatch(/^output\n── reopened · /);
  });
});

describe('a closed session whose process an earlier Mindal left', () => {
  /** Mindal is started, and the process of this session answers only when the returned function is called. */
  const startSlowly = async (machine: Machine, id: SessionId): Promise<() => void> => {
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    await machine.start();
    expect(machine.core.host.isLookedFor(id)).toBe(true);
    return () => {
      machine.backend.slow.delete(id);
      answer();
    };
  };
  const two = async () => {
    const machine = new Machine();
    await machine.start();
    const { id } = machine.first();
    const closed = await machine.open();
    await closed.program.output('output\r\n');
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(2));
    await turn();
    return { machine, id, closed };
  };

  it('does not come back when it was closed while its process was looked for, and keeps its history', async () => {
    const { machine, id, closed } = await two();
    machine.kill();
    await startSlowly(machine, closed.id);
    await machine.call('session.close', { session: closed.id });
    // Killed before the process answered: its note says nothing of the close.
    machine.kill();
    // The next one is killed before that too.
    await startSlowly(machine, closed.id);
    machine.kill();
    machine.backend.slow.clear();
    expect(closed.program.note).not.toHaveProperty('closing');
    await machine.start();
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual([id]);
    await vi.waitFor(() => expect(closed.program.ended).toBe(true));
    expect(closed.program.isRunning).toBe(false);
    await machine.call('session.reopen', { session: closed.id });
    expect(await machine.read(closed.id)).toMatch(/^output\n\n?── reopened · /);
  });

  it('is told apart by its process, also when it is not listed for a reopen', async () => {
    const machine = new Machine();
    await machine.start();
    const { id } = machine.first();
    const { id: other } = await machine.call<Workspace>('workspace.create', { name: 'other', cwd: machine.home });
    const closed = await machine.open({ workspace: other });
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(2));
    machine.kill();
    await startSlowly(machine, closed.id);
    // The sessions of a closed workspace are not in the list.
    await machine.call('workspace.close', { workspace: other });
    machine.kill();
    machine.backend.slow.clear();
    expect(machine.saved()).not.toHaveProperty('closed');
    await machine.start();
    await vi.waitFor(() => expect(closed.program.ended).toBe(true));
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual([id]);
    // Nothing is kept of a process that is gone.
    machine.core.persistence.saveNow();
    expect(machine.saved()).not.toHaveProperty('closedRuns');
  });

  it('is not in the quit question while its process is looked for, and ended by any quit', async () => {
    const { machine, closed } = await two();
    machine.kill();
    await startSlowly(machine, closed.id);
    await machine.call('session.close', { session: closed.id });
    machine.kill();
    const answer = await startSlowly(machine, closed.id);
    expect(await machine.core.programsToLose(20)).toEqual(new Map());
    const quit = machine.quit('leave');
    await turn();
    answer();
    await quit;
    expect(closed.program.ended).toBe(true);
  });

  it.each(['with', 'without'])('starts anew when it is reopened while that process is looked for, %s a note of the close', async (note) => {
    const { machine, id, closed } = await two();
    closed.program.ignoresSignals = true;
    if (note === 'without') {
      machine.kill();
      await startSlowly(machine, closed.id);
    }
    await machine.call('session.close', { session: closed.id });
    machine.kill();
    expect(closed.program.isRunning).toBe(true);
    const answer = await startSlowly(machine, closed.id);
    await machine.call('session.reopen', { session: closed.id });
    answer();
    await machine.core.host.get(closed.id)!.whenSpawned();
    // The old process is gone, its note never said that the session is closed, and the new shell runs.
    expect(closed.program.ended).toBe(true);
    expect(closed.program.note).toMatchObject({ closing: true });
    expect(closed.program.note).not.toHaveProperty('closed');
    expect(machine.core.model.listSessions().map((s) => [s.id, s.state])).toEqual([[id, 'running'], [closed.id, 'running']]);
    expect(await machine.read(closed.id)).not.toContain('failed to start');
    expect(machine.backend.processOf(closed.id)!.isRunning).toBe(true);
  });

  it('has its whole history after a reopen when Mindal was killed right after the close', async () => {
    const { machine, closed } = await two();
    closed.program.ignoresSignals = true;
    // The history does not come before the kill.
    vi.spyOn(closed.program, 'history').mockImplementationOnce(() => {
      throw new Error('too late');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await machine.call('session.close', { session: closed.id });
    machine.kill();
    await machine.start();
    await vi.waitFor(() => expect(closed.program.ended).toBe(true));
    await machine.call('session.reopen', { session: closed.id });
    expect(await machine.read(closed.id)).toMatch(/^output\n\n?── reopened · /);
  });

  it('is ended all the same when it does not give its history', async () => {
    const { machine, closed } = await two();
    closed.program.isSilent = true;
    await machine.call('session.close', { session: closed.id });
    machine.kill();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await machine.start();
    await vi.waitFor(() => expect(closed.program.ended).toBe(true), 5_000);
  });
});

describe('a session that was reopened after the state was saved for the last time', () => {
  /** The state calls the session closed. It was reopened, and since then nothing could be saved. */
  const reopened = async (end: 'kill' | 'leave') => {
    const machine = new Machine();
    await machine.start();
    const { id } = machine.first();
    const closed = await machine.open();
    await machine.call('session.close', { session: closed.id });
    await vi.waitFor(() => expect(closed.program.ended).toBe(true));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(machine.core.model, 'exportState').mockImplementation(() => {
      throw new Error('nothing can be written');
    });
    await machine.call('session.reopen', { session: closed.id });
    await machine.core.host.get(closed.id)!.whenSpawned();
    const program = machine.backend.processOf(closed.id)!;
    await program.output('work\r\n');
    await turn();
    if (end === 'kill') machine.kill();
    else await machine.quit('leave').catch(() => {});
    expect(machine.saved()).toMatchObject({ sessions: [{ id }], retiredIds: [closed.id], closed: [{ sessions: [{ id: closed.id }] }] });
    expect(program.isRunning).toBe(true);
    return { machine, id, closed: closed.id, program };
  };
  const listed = (machine: Machine): SessionId[] => machine.core.model.listSessions().map((s) => s.id);

  it.each(['kill', 'leave'] as const)('comes back with its program (%s), and is closed no more', async (end) => {
    const { machine, id, closed, program } = await reopened(end);
    await machine.start();
    expect(listed(machine)).toEqual([id, closed]);
    expect(program.signals).toEqual([]);
    expect(program.isRunning).toBe(true);
    expect(await machine.read(closed)).toContain('work');
    // It is not listed for a reopen beside itself, also not for the start after.
    await expect(machine.call('session.reopen', { session: closed })).rejects.toMatchObject({ code: 'not_found' });
    expect(machine.saved()).toMatchObject({ sessions: [{ id }, { id: closed }], retiredIds: [] });
    expect(machine.saved()).not.toHaveProperty('closed');
    // Closed now, it is ended and stays closed.
    await machine.call('session.close', { session: closed });
    await vi.waitFor(() => expect(program.ended).toBe(true));
    await machine.restart();
    expect(listed(machine)).toEqual([id]);
  });

  it('is what a reopen gives while its process is looked for', async () => {
    const { machine, id, closed, program } = await reopened('kill');
    let answer!: () => void;
    machine.backend.slow.set(closed, new Promise((resolve) => (answer = resolve)));
    await machine.start();
    expect(listed(machine)).toEqual([id]);
    // A quit would lose its program.
    expect(await machine.core.programsToLose(20)).toEqual(new Map([[closed, null]]));
    const asking = machine.call('session.reopen', {});
    await turn();
    answer();
    expect(await asking).toMatchObject({ id: closed, state: 'running' });
    expect(listed(machine)).toEqual([id, closed]);
    expect(program.isRunning).toBe(true);
    expect(machine.backend.processOf(closed)).toBe(program);
    // It is the session with that program, no new shell that finds its place taken.
    expect(machine.core.host.get(closed)!.isAdopted).toBe(true);
    expect(await machine.read(closed)).toContain('work');
    expect(machine.get(closed).state).toBe('running');
  });

  it.each(['parent', 'helper'] as const)('comes back alone when only the %s has a process, and the other one can still be reopened', async (survivor) => {
    const machine = new Machine();
    await machine.start();
    const { id } = machine.first();
    const parent = await machine.open({ name: 'parent' });
    const helper = await machine.open({ owner: parent.id, parent: parent.id, name: 'helper' });
    await parent.program.output('old output of the parent\r\n');
    await helper.program.output('old output of the helper\r\n');
    await machine.call('session.close', { session: parent.id, withHelpers: true });
    await machine.core.saveSnapshots();
    await vi.waitFor(() => expect([parent.program.ended, helper.program.ended]).toEqual([true, true]));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(machine.core.model, 'exportState').mockImplementation(() => {
      throw new Error('nothing can be written');
    });
    await machine.call('session.reopen', {});
    const [back, other] = survivor === 'parent' ? [parent.id, helper.id] : [helper.id, parent.id];
    for (const session of [back, other]) await machine.core.host.get(session)!.whenSpawned();
    await machine.call('session.close', { session: other });
    await vi.waitFor(() => expect(machine.backend.processOf(other)).toBeUndefined());
    machine.kill();

    let answer!: () => void;
    machine.backend.slow.set(back, new Promise((resolve) => (answer = resolve)));
    await machine.start();
    // Asked for while nobody knows yet what becomes of the first one.
    const asking = machine.call('session.reopen', { session: other });
    await turn();
    answer();
    expect(await asking).toMatchObject({ id: other, state: 'running', parent: survivor === 'parent' ? parent.id : null });
    expect(listed(machine)).toEqual([id, parent.id, helper.id]);
    expect(machine.core.host.get(back)!.isAdopted).toBe(true);
    expect(await machine.read(other)).toMatch(new RegExp(`^old output of the ${survivor === 'parent' ? 'helper' : 'parent'}\\n\\n?── reopened · `));
    machine.core.persistence.saveNow();
    expect(machine.saved()).not.toHaveProperty('closed');
  });

  it('leaves the others in the list of closed sessions, with their history, also for later starts', async () => {
    const { machine, id, closed } = await reopened('kill');
    // As if two more had been closed with it, above and below it.
    const state = machine.saved() as unknown as ModelState;
    const entry = state.closed![0]!;
    const [own] = entry.sessions as [ClosedSession];
    const more = (other: SessionId, parent: SessionId | null): ClosedSession => ({ ...own, id: other, name: other.slice(2), parent });
    entry.sessions = [more('s_aaaa', null), { ...own, parent: 's_aaaa' }, more('s_bbbb', closed)];
    writeFileSync(machine.statePath, JSON.stringify(state));
    for (const other of ['s_aaaa', 's_bbbb']) writeFileSync(join(machine.dataDir, 'history', `${other}.snap`), `history of ${other}\r\n`);
    await machine.start();
    await machine.restart();
    expect(listed(machine)).toEqual([id, closed]);
    await machine.call('session.reopen', {});
    // Where it was closed: after the first session.
    expect(listed(machine)).toEqual([id, 's_aaaa', 's_bbbb', closed]);
    expect(machine.get('s_bbbb').parent).toBe('s_aaaa');
    for (const other of ['s_aaaa', 's_bbbb']) expect(await machine.read(other)).toContain(`history of ${other}`);
  });

  it('is not started anew beside its process when that cannot be used', async () => {
    const { machine, id, closed, program } = await reopened('kill');
    machine.backend.silent.add(closed);
    await machine.start();
    await expect(machine.call('session.reopen', { session: closed })).rejects.toThrow('is still there and cannot be used');
    expect(listed(machine)).toEqual([id]);
    expect(program.isRunning).toBe(true);
    // The next start that can use it brings it back.
    machine.backend.silent.clear();
    machine.kill();
    await machine.start();
    expect(listed(machine)).toEqual([id, closed]);
    expect(program.isRunning).toBe(true);
  });

  it('comes back too when the state is of a build that did not say which process was closed', async () => {
    const machine = new Machine();
    await machine.start();
    const { id } = machine.first();
    const other = await machine.open();
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(2));
    machine.kill();
    machine.backend.slow.set(other.id, new Promise(() => {}));
    await machine.start();
    await machine.call('session.close', { session: other.id });
    machine.kill();
    machine.backend.slow.clear();
    const { closedRuns, ...state } = machine.saved() as unknown as Record<string, unknown>;
    expect(closedRuns).toEqual({ [other.id]: machine.backend.runOf(other.id) });
    writeFileSync(machine.statePath, JSON.stringify(state));
    await machine.start();
    expect(listed(machine)).toEqual([id, other.id]);
    expect(other.program.isRunning).toBe(true);
  });
});

describe('a session that was closed and reopened while its process is being ended', () => {
  /** A machine whose Claude session was closed, and whose process takes its time to end. */
  const closed = async () => {
    const machine = new Machine();
    const claudeConfigDir = join(machine.root, 'claude');
    mkdirSync(join(claudeConfigDir, 'projects', '-w'), { recursive: true });
    writeFileSync(join(claudeConfigDir, 'projects', '-w', `${CLAUDE_ID}.jsonl`), '{}\n');
    const options = { claudeConfigDir, host: { killGraceMs: 1_000, promptSettleMs: 5, platform: 'linux' as const } };
    await machine.start(options);
    const { id, program } = machine.first();
    await program.output('output\r\n');
    await machine.core.saveSnapshots();
    await program.run('claude "a task"', '/w');
    await machine.call('session.setBar', { session: id, items: [], claudeSession: CLAUDE_ID });
    program.ignoresSignals = true;
    return { machine, options, id, program };
  };
  /** The session is there with a new shell, into which this line is typed. */
  const expectBack = async (machine: Machine, id: SessionId, old: FakeProcess, line: string): Promise<void> => {
    expect(machine.core.model.listSessions().map((s) => [s.id, s.state])).toEqual([[id, 'running']]);
    await machine.core.host.get(id)!.whenSpawned();
    expect(old.ended).toBe(true);
    await machine.backend.processOf(id)!.prompt();
    expect(await machine.typed(id)).toBe(line);
    expect(await machine.read(id)).toMatch(/^output\n/);
  };

  it('comes back when Mindal is killed then', async () => {
    const { machine, options, id, program } = await closed();
    await machine.call('session.close', { session: id });
    await machine.call('session.reopen', { session: id });
    await vi.waitFor(() => expect(machine.saved().sessions.map((s) => s.id)).toEqual([id]));
    await turn();
    expect(program.note).toMatchObject({ closing: true });
    machine.kill();
    await machine.start(options);
    await expectBack(machine, id, program, `claude --resume ${CLAUDE_ID}\r`);
  });

  it.each(['before', 'after'])('comes back also when it was closed while its process was looked for, which was found %s the reopen', async (when) => {
    const { machine, options, id, program } = await closed();
    await turn();
    machine.kill();
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    await machine.start(options);
    await machine.call('session.close', { session: id });
    if (when === 'before') {
      answer();
      await vi.waitFor(() => expect(program.note).toEqual({ closing: true, closed: true }));
    }
    await machine.call('session.reopen', { session: id });
    answer();
    await vi.waitFor(() => expect(program.note).toMatchObject({ closing: true }));
    await vi.waitFor(() => expect(machine.saved().sessions.map((s) => s.id)).toEqual([id]));
    await turn();
    expect(program.note).not.toHaveProperty('closed');
    machine.kill();
    machine.backend.slow.clear();
    await machine.start(options);
    // Its Claude line was only in the note, which nobody had read when it was closed.
    await expectBack(machine, id, program, '');
  });

  it('stays closed when it is closed again', async () => {
    const { machine, options, id, program } = await closed();
    const other = await machine.open();
    await machine.call('session.close', { session: id });
    await machine.call('session.reopen', { session: id });
    await machine.call('session.close', { session: id });
    await vi.waitFor(() => expect(machine.saved().sessions.map((s) => s.id)).toEqual([other.id]));
    // For a next Mindal whose state still has the session.
    expect(program.note).toEqual({ closing: true, closed: true });
    machine.kill();
    await machine.start(options);
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual([other.id]);
    await vi.waitFor(() => expect(program.ended).toBe(true), 5_000);
  });
});

describe('a process whose session the saved state does not know', () => {
  it('comes back as a session in the first workspace', async () => {
    const machine = new Machine();
    await machine.start();
    const { id } = machine.first();
    const state = readFileSync(machine.statePath, 'utf8');
    const late = await machine.open({ name: 'worker', exec: 'npm run dev', owner: id, parent: id });
    await machine.call('session.setStatus', { session: late.id, state: 'working', msg: 'half done' });
    await turn();
    machine.kill();
    writeFileSync(machine.statePath, state);
    await machine.start();
    expect(machine.core.model.listSessions().map((s) => s.id)).toEqual([id, late.id]);
    expect(machine.get(late.id)).toMatchObject({
      name: 'worker', mode: 'exec', exec: 'npm run dev', state: 'running', parent: null, owner: 'user', userInput: 'unlocked', status: { state: 'working', msg: 'half done' },
    });
    expect(machine.saved().sessions.map((s) => s.id)).toEqual([id, late.id]);
  });

  it('comes back when the whole state was lost, without another shell beside it', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open({ name: 'shell-2' });
    await machine.open({ name: 'over' }).then((over) => over.program.exit(2));
    await program.run('vim', '/w');
    await turn();
    machine.kill();
    writeFileSync(machine.statePath, 'broken');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await machine.start();
    const sessions = machine.core.model.listSessions();
    expect(sessions.map((s) => s.id).slice(0, 2).sort()).toEqual([id, other.id].sort());
    expect(sessions.map((s) => [s.name, s.state, s.exitCode])).toEqual([['shell', 'running', null], ['shell-2', 'running', null], ['over', 'exited', 2]]);
    expect(machine.get(id).cwd).toBe('/w');
    expect(machine.backend.started).toHaveLength(3);
  });

  it('is part of the quit question while it is looked for, and ended by Stop only then', async () => {
    for (const how of ['stop', 'leave', 'not asked'] as const) {
      const machine = new Machine();
      await machine.start();
      const { id, program } = machine.first();
      await program.run('claude', '/w');
      program.foreground = 'claude';
      await turn();
      machine.kill();
      rmSync(machine.statePath);
      let answer!: () => void;
      machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
      const core = await machine.start();
      const [{ id: idle }] = core.model.listSessions() as [Session];
      expect([idle === id, core.host.isLookedFor(id)]).toEqual([false, true]);
      if (how !== 'not asked') expect([...(await core.programsToLose(20))]).toEqual([[id, null]]);
      const quit = machine.quit(how === 'leave' ? 'leave' : 'stop');
      await turn();
      answer();
      await quit;
      expect([how, program.isRunning, program.signals.length > 0]).toEqual([how, how !== 'stop', how === 'stop']);
      if (how === 'stop') continue;
      // It is there again at the next start.
      machine.backend.slow.clear();
      await machine.start();
      expect(machine.get(id)).toMatchObject({ state: 'running' });
    }
  }, 20_000);

  it('is waited for by the quit question, which then knows its name and its program', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    program.foreground = 'claude';
    const over = await machine.open({ name: 'over' });
    await over.program.exit(0);
    await turn();
    machine.kill();
    rmSync(machine.statePath);
    const answers: Array<() => void> = [];
    for (const session of [id, over.id]) machine.backend.slow.set(session, new Promise((resolve) => answers.push(resolve)));
    const core = await machine.start();
    const programs = core.programsToLose();
    await turn();
    for (const answer of answers) answer();
    expect([...(await programs)]).toEqual([[id, 'claude']]);
    // The new shell of this start has its name.
    expect(machine.get(id).name).toBe('shell-2');
  });

  it('is let alone when it cannot be used', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    machine.kill();
    rmSync(machine.statePath);
    machine.backend.silent.add(id);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await machine.start();
    await machine.quit();
    expect(program.isRunning).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe('a process that does not answer', () => {
  it('leaves its session with the saved history and the reason; only a close ends it', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open();
    await other.program.output('fine');
    await program.output('saved output');
    await machine.core.saveSnapshots();
    machine.backend.silent.add(id);
    await machine.restart();
    expect(await machine.read(id)).toMatch(/^saved output\nmindal: its process does not answer\. Its program may still be running: /);
    expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: null });
    expect(await machine.read(other.id)).toBe('fine');
    // A quit does not touch it, and it goes on when it answers again.
    await machine.quit();
    expect(program.isRunning).toBe(true);
    machine.backend.silent.clear();
    await machine.start();
    expect(machine.get(id).state).toBe('running');
    machine.backend.silent.add(id);
    await machine.restart();
    await machine.call('session.close', { session: id });
    await vi.waitFor(() => expect(program.isRunning).toBe(false));
  });

  it('keeps what is saved of its session until it is known that the process is gone', async () => {
    const machine = new Machine(RESTORE_NPM);
    await machine.start();
    const { id, program } = machine.first();
    await program.run('npm run dev', '/w');
    await machine.call('session.setBar', { session: id, items: [], claudeSession: CLAUDE_ID });
    const kept = { state: 'running', exitCode: null, restoreLine: { line: 'npm run dev', cwd: '/w' }, claudeSession: CLAUDE_ID };
    await vi.waitFor(() => expect(machine.savedSession(id)).toMatchObject(kept));
    machine.backend.silent.add(id);
    for (let start = 1; start <= 2; start++) {
      await machine.restart();
      expect(machine.get(id)).toMatchObject({ state: 'exited', exitCode: null });
      machine.core.persistence.saveNow();
      expect(machine.savedSession(id)).toMatchObject(kept);
    }
    await machine.quit();
    expect(machine.savedSession(id)).toMatchObject(kept);
    // The computer went down: the session is restored like any other.
    await program.die();
    machine.backend.silent.clear();
    await machine.start();
    await machine.core.host.get(id)!.whenSpawned();
    expect(machine.get(id).state).toBe('running');
    await machine.backend.processOf(id)!.prompt();
    expect(await machine.typed(id)).toBe('npm run dev\r');
  });

  it('keeps no line in the state when restore is turned off', async () => {
    const machine = new Machine(RESTORE_NPM);
    await machine.start();
    const { id, program } = machine.first();
    await program.run('TOKEN=x npm run dev', '/w');
    await vi.waitFor(() => expect(machine.savedSession(id)?.restoreLine).toBeDefined());
    machine.backend.silent.add(id);
    await machine.restart();
    writeFileSync(join(machine.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    await vi.waitFor(() => expect(machine.savedSession(id)).not.toHaveProperty('restoreLine'));
    writeFileSync(join(machine.dataDir, 'settings.yaml'), RESTORE_NPM);
    await vi.waitFor(() => expect(machine.core.settings().values.restore.enabled).toBe(true));
    machine.kill();
    const state = machine.saved();
    state.sessions[0]!.restoreLine = { line: 'TOKEN=x npm run dev', cwd: '/w' };
    writeFileSync(machine.statePath, JSON.stringify(state));
    writeFileSync(join(machine.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    await machine.start();
    expect(machine.savedSession(id)).toMatchObject({ state: 'running' });
    expect(readFileSync(machine.statePath, 'utf8')).not.toContain('TOKEN');
  });

  it('is let alone, too, when that happens while Mindal runs; a close ends it and removes what was kept', async () => {
    const machine = new Machine(RESTORE_NPM);
    await machine.start();
    const { id, program } = machine.first();
    await program.run('npm run dev', '/w');
    await program.output('saved output');
    await machine.core.saveSnapshots();
    machine.backend.silent.add(id);
    await program.loseConnection();
    await vi.waitFor(() => expect(machine.get(id).state).toBe('exited'));
    expect(await machine.read(id)).toMatch(/saved output\nmindal: its process does not answer\. Its program may still be running: /);
    machine.core.persistence.saveNow();
    const kept = { state: 'running', restoreLine: { line: 'npm run dev' } };
    expect(machine.savedSession(id)).toMatchObject(kept);
    await machine.quit();
    expect([program.isRunning, program.signals]).toEqual([true, []]);
    expect(machine.savedSession(id)).toMatchObject(kept);
    // It answers again.
    machine.backend.silent.clear();
    await machine.start();
    expect(machine.get(id).state).toBe('running');
    expect(machine.core.model.restoreLineOf(id)?.line).toBe('npm run dev');
    machine.backend.silent.add(id);
    await program.loseConnection();
    await vi.waitFor(() => expect(machine.get(id).state).toBe('exited'));
    await machine.call('session.close', { session: id });
    await vi.waitFor(() => expect(program.isRunning).toBe(false));
    await vi.waitFor(() => expect(machine.saved().sessions).toEqual([]));
    expect(machine.core.model.closedEntry({ session: id }).sessions[0]).not.toHaveProperty('restoreLine');
  });

  it('is let alone when Mindal goes while the lost connection is made again, and ended when its session is closed then', async () => {
    for (const how of ['leave', 'stop', 'close'] as const) {
      const machine = new Machine();
      await machine.start();
      const { id, program } = machine.first();
      let answer!: () => void;
      machine.backend.silent.add(id);
      machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
      await program.loseConnection();
      const gone = how === 'close' ? machine.call('session.close', { session: id }) : machine.quit(how);
      await turn();
      answer();
      await gone;
      if (how === 'close') await vi.waitFor(() => expect(program.isRunning).toBe(false));
      else expect([how, program.isRunning, program.signals]).toEqual([how, true, []]);
    }
  });

  it('is let alone by a quit that comes before it is known, which starts nothing either', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const [usable, dead, held] = [await machine.open(), await machine.open(), await machine.open()];
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(4));
    machine.kill();
    await dead.program.die();
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => (answer = resolve));
    for (const session of [id, usable.id, dead.id]) machine.backend.slow.set(session, slow);
    machine.backend.silent.add(id);
    await machine.start();
    // The quit waits for the history of another session.
    held.program.isSilent = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const quit = machine.quit();
    await turn();
    answer();
    await quit;
    expect([program.isRunning, program.signals, usable.program.ended]).toEqual([true, [], true]);
    expect(machine.backend.started).toHaveLength(4);
    expect(machine.saved().sessions.map((s) => s.state)).toEqual(['running', 'running', 'running', 'running']);
  });

  it('is ended when its session was closed before a signal came', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    await turn();
    machine.kill();
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    await machine.start();
    await machine.call('session.close', { session: id });
    const left = machine.quit('leave');
    await turn();
    answer();
    await left;
    expect(program.ended).toBe(true);
  });

  it('holds up neither the start nor the others, and its session goes on when it answers', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open();
    await program.output('output');
    await machine.call('session.setStatus', { session: id, state: 'blocked' });
    await turn();
    machine.kill();
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    await machine.start();
    const events: string[] = [];
    machine.core.model.subscribe(({ event }) => events.push(event));
    expect(await machine.read(other.id)).toBe('');
    // What is asked or set now waits, and what the window gives it arrives.
    const hosted = machine.core.host.get(id)!;
    const dropped = vi.fn();
    hosted.onOutput(() => {}, dropped);
    hosted.resize(90, 20);
    hosted.input('typed');
    const reading = machine.read(id);
    const waiting = waitForSession(machine.core.model, { session: id, statuses: ['blocked'] });
    const setting = machine.call('session.setStatus', { session: id, state: 'working' });
    await turn();
    expect([events, dropped.mock.calls.length]).toEqual([[], 0]);
    answer();
    expect(await reading).toBe('output');
    expect(await waiting).toEqual({ status: 'blocked' });
    await setting;
    expect(events).toEqual(['session.updated', 'session.status', 'session.status']);
    expect(machine.get(id).status.state).toBe('working');
    expect([dropped.mock.calls.length, program.written, program.sizes]).toEqual([1, ['typed'], [[90, 20]]]);
  });

  it('is ended when its session was closed before it answered', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    await program.output('output');
    await machine.core.saveSnapshots();
    await turn();
    machine.kill();
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    await machine.start();
    await machine.call('session.close', { session: id });
    const reopened = machine.call('session.reopen', { session: id });
    answer();
    await reopened;
    await machine.core.host.get(id)!.whenSpawned();
    expect(program.ended).toBe(true);
    expect(await machine.read(id)).toMatch(/^output\n── reopened · /);
  });
});

describe('a start that goes wrong', () => {
  it('asks for every saved session when nobody can tell which processes are there', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    machine.backend.findError = new Error('Cannot tell which sessions are still running: EACCES');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const core = await machine.restart();
    expect(core.leftoversError).toBe('Cannot tell which sessions are still running: EACCES');
    expect([machine.get(id).state, machine.backend.processOf(id)]).toEqual(['running', program]);
  });

  it('leaves the programs that it found, and ends those that it started', async () => {
    const machine = new Machine();
    await machine.start();
    const { program } = machine.first();
    const dead = await machine.open();
    const over = await machine.open();
    await over.program.exit(0);
    await turn();
    machine.kill();
    await dead.program.die();
    // A folder where the temp file must go: the state cannot be saved.
    const obstacle = join(machine.dataDir, `state.json.${process.pid}.tmp`);
    mkdirSync(obstacle);
    await expect(machine.start()).rejects.toThrow();
    expect(machine.backend.started.map((p) => [p.isConnected, p.ended])).toEqual([[false, false], [false, true], [false, false], [false, true]]);
    expect(program.signals).toEqual([]);
    rmSync(obstacle, { recursive: true });
    await machine.start();
    expect(program.isConnected).toBe(true);
  });
});

describe('the note of another version', () => {
  it('may lack or misspell anything, and keeps the fields that this one does not know', async () => {
    const machine = new Machine();
    await machine.start();
    const { id, program } = machine.first();
    const other = await machine.open();
    await turn();
    machine.kill();
    program.note = { later: { a: 1 }, status: { state: 'thinking', msg: 1 }, bar: [{ type: 'hologram' }], commands: 'none', exited: 0, restoreLine: ['x'] };
    other.program.note = 'nothing';
    await machine.start();
    for (const session of [id, other.id]) expect(machine.get(session)).toMatchObject({ state: 'running', bar: [], status: { state: 'idle', msg: null } });
    await machine.call('session.setStatus', { session: id, state: 'done' });
    await vi.waitFor(() => expect(program.note).toMatchObject({ later: { a: 1 }, status: { state: 'done' }, reported: 'done' }));
  });
});

describe('restore.enabled: false', () => {
  it('keeps the line of a session that goes on out of state.json', async () => {
    const machine = new Machine(RESTORE_ON);
    await machine.start();
    const { id, program } = machine.first();
    await program.run('TOKEN=x claude', '/w');
    await vi.waitFor(() => expect(readFileSync(machine.statePath, 'utf8')).toContain('TOKEN'));
    machine.kill();
    writeFileSync(join(machine.dataDir, 'settings.yaml'), 'restore:\n  enabled: false\n');
    await machine.start();
    expect(machine.core.model.restoreLineOf(id)).toBeNull();
    expect(readFileSync(machine.statePath, 'utf8')).not.toContain('TOKEN');
  });
});
