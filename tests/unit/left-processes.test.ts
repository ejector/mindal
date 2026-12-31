// What a start does with a process that an earlier Mindal left: every case in one table. A program
// is ended only when the state or its own note says that this very process was closed (or was to be
// ended by a quit); in doubt it goes on. The code is `decide` and `decideUnknown` in `core.ts`.
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelState } from '../../src/core/model';
import { Machine, removeMachines, turn } from '../machine';

// The cases run beside each other: a start waits up to a second for a process that is late.
beforeAll(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterAll(async () => {
  await removeMachines();
  vi.restoreAllMocks();
});

/** Where the session is in the state: in the list, among the closed ones, or nowhere. */
type InState = 'listed' | 'closed' | 'unknown';
/** Which process of the session the state names as closed (`closedRuns`): this one, an earlier one, or none. */
type Named = 'this' | 'earlier' | 'none';
/** `untold`: nobody can tell which process it is. `untold first`: only when the start begins. */
type Told = 'told' | 'untold' | 'untold first';
/** What the process's note says of its end. */
type Note = '-' | 'closing' | 'closed';
/** `late`: after what happens `meanwhile`. `unusable`: it is there and does not answer. `gone`: there is none. */
type Answer = 'at once' | 'late' | 'unusable' | 'gone';
type Meanwhile = '-' | 'close' | 'reopen' | 'close, reopen' | 'leave' | 'stop';
type Program = 'goes on' | 'ended';
/** `same`: the session goes on with its program. `new`: it has a new shell. `exited`: it is shown so, and why. */
type Shown = 'same' | 'new' | 'exited' | 'not there';
/** Whether the state names the process as closed afterwards. */
type Kept = 'named' | '-';
type Case = [InState, Named, Told, Note, Answer, Meanwhile, Program, Shown, Kept];

const CASES: Case[] = [
  // The state names this process: it is ended, whatever its note says. A session that is in the
  // list was reopened after the close, and starts anew; unless it was closed once more.
  ['listed', 'this', 'told', '-', 'at once', '-', 'ended', 'new', '-'],
  ['listed', 'this', 'told', 'closing', 'at once', '-', 'ended', 'new', '-'],
  ['listed', 'this', 'told', 'closed', 'at once', '-', 'ended', 'not there', '-'],
  ['listed', 'this', 'told', '-', 'unusable', '-', 'ended', 'new', '-'],
  ['listed', 'this', 'told', '-', 'late', 'close', 'ended', 'not there', '-'],
  ['listed', 'this', 'told', '-', 'late', 'close, reopen', 'ended', 'new', '-'],
  ['listed', 'this', 'told', '-', 'late', 'leave', 'ended', 'new', '-'],
  ['listed', 'this', 'told', '-', 'late', 'stop', 'ended', 'new', '-'],
  ['closed', 'this', 'told', '-', 'at once', '-', 'ended', 'not there', '-'],
  ['closed', 'this', 'told', 'closing', 'at once', '-', 'ended', 'not there', '-'],
  ['closed', 'this', 'told', 'closed', 'at once', '-', 'ended', 'not there', '-'],
  ['closed', 'this', 'told', '-', 'unusable', '-', 'ended', 'not there', '-'],
  ['closed', 'this', 'told', '-', 'late', 'reopen', 'ended', 'new', '-'],
  ['closed', 'this', 'told', '-', 'late', 'leave', 'ended', 'not there', '-'],
  ['closed', 'this', 'told', '-', 'late', 'stop', 'ended', 'not there', '-'],
  // A session of a closed workspace is not listed as closed.
  ['unknown', 'this', 'told', '-', 'at once', '-', 'ended', 'not there', '-'],

  // Whether it is the named one can be told only later.
  ['listed', 'this', 'untold first', '-', 'at once', '-', 'ended', 'new', '-'],
  ['closed', 'this', 'untold first', '-', 'at once', '-', 'ended', 'not there', '-'],
  ['closed', 'this', 'untold first', '-', 'late', 'reopen', 'ended', 'new', '-'],
  ['closed', 'this', 'untold first', '-', 'late', 'leave', 'ended', 'not there', '-'],

  // It cannot be told at all: the program goes on, and from then on it is in use and no longer named.
  // One that does not answer stays named, for the start that can tell.
  ['listed', 'this', 'untold', '-', 'at once', '-', 'goes on', 'same', '-'],
  ['listed', 'this', 'untold', 'closing', 'at once', '-', 'ended', 'new', '-'],
  ['listed', 'this', 'untold', 'closed', 'at once', '-', 'ended', 'not there', '-'],
  ['listed', 'this', 'untold', '-', 'unusable', '-', 'goes on', 'exited', 'named'],
  ['listed', 'this', 'untold', '-', 'late', 'close', 'ended', 'not there', '-'],
  ['listed', 'this', 'untold', '-', 'late', 'close, reopen', 'ended', 'new', '-'],
  ['listed', 'this', 'untold', '-', 'late', 'leave', 'goes on', 'same', 'named'],
  ['closed', 'this', 'untold', '-', 'at once', '-', 'goes on', 'same', '-'],
  ['closed', 'this', 'untold', 'closing', 'at once', '-', 'ended', 'not there', '-'],
  ['closed', 'this', 'untold', 'closed', 'at once', '-', 'ended', 'not there', '-'],
  ['closed', 'this', 'untold', '-', 'unusable', '-', 'goes on', 'not there', 'named'],
  ['closed', 'this', 'untold', '-', 'late', 'reopen', 'goes on', 'same', '-'],
  ['closed', 'this', 'untold', '-', 'late', 'leave', 'goes on', 'not there', 'named'],

  // The state names an earlier process of the session, or none: only the note of this one can end it.
  ...(['earlier', 'none'] as const).flatMap((named): Case[] => [
    ['listed', named, 'told', '-', 'at once', '-', 'goes on', 'same', '-'],
    ['listed', named, 'told', 'closing', 'at once', '-', 'ended', 'new', '-'],
    ['listed', named, 'told', 'closed', 'at once', '-', 'ended', 'not there', '-'],
    ['listed', named, 'told', '-', 'unusable', '-', 'goes on', 'exited', '-'],
    ['listed', named, 'told', '-', 'late', 'close', 'ended', 'not there', '-'],
    ['listed', named, 'told', '-', 'late', 'close, reopen', 'ended', 'new', '-'],
    ['listed', named, 'told', '-', 'late', 'leave', 'goes on', 'same', '-'],
    ['listed', named, 'told', '-', 'late', 'stop', 'ended', 'new', '-'],
    // It was reopened, and that could not be saved.
    ['closed', named, 'told', '-', 'at once', '-', 'goes on', 'same', '-'],
    ['closed', named, 'told', 'closing', 'at once', '-', 'ended', 'not there', '-'],
    ['closed', named, 'told', 'closed', 'at once', '-', 'ended', 'not there', '-'],
    ['closed', named, 'told', '-', 'unusable', '-', 'goes on', 'not there', '-'],
    ['closed', named, 'told', '-', 'late', 'reopen', 'goes on', 'same', '-'],
    ['closed', named, 'told', '-', 'late', 'leave', 'goes on', 'not there', '-'],
    // Nobody was asked about it.
    ['closed', named, 'told', '-', 'late', 'stop', 'goes on', 'not there', '-'],
  ]),
  ['unknown', 'none', 'told', '-', 'at once', '-', 'goes on', 'same', '-'],
  ['unknown', 'none', 'told', 'closing', 'at once', '-', 'ended', 'not there', '-'],
  ['unknown', 'none', 'told', 'closed', 'at once', '-', 'ended', 'not there', '-'],
  ['unknown', 'none', 'told', '-', 'unusable', '-', 'goes on', 'not there', '-'],
  ['unknown', 'none', 'told', '-', 'late', 'leave', 'goes on', 'not there', '-'],
  ['unknown', 'none', 'told', '-', 'late', 'stop', 'goes on', 'not there', '-'],

  // It is gone.
  ['listed', 'this', 'told', '-', 'gone', '-', 'ended', 'new', '-'],
  ['listed', 'none', 'told', '-', 'gone', '-', 'ended', 'new', '-'],
  ['closed', 'this', 'told', '-', 'gone', '-', 'ended', 'not there', '-'],
  ['unknown', 'none', 'told', '-', 'gone', '-', 'ended', 'not there', '-'],
];

describe.concurrent.each(['found', 'not looked up: `find` fails'] as const)('a process that an earlier Mindal left, %s', (search) => {
  // Without `find` only the processes of the sessions that the state names are looked for. What happens meanwhile makes no difference.
  const cases = CASES.filter(([inState, named, , , answer]) => search === 'found' || (answer !== 'late' && (inState === 'listed' || named !== 'none')));

  it.each(cases)('session %s, named: %s (%s), note: %s, it answers %s, meanwhile: %s → the program %s, the session: %s, state: %s', async (...row) => {
    const [inState, named, told, noted, answer, meanwhile, expectedProgram, expectedShown, kept] = row;
    const machine = new Machine();
    await machine.start();
    const { id: other } = machine.first();
    const { id, program } = await machine.open();
    await program.output('work\r\n');
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(2));
    await turn();
    // What a close leaves in the state is what a close writes.
    const { backend } = machine;
    const run = backend.runOf(id)!;
    const listed = machine.core.model.exportState();
    machine.core.model.closeSession({ session: id });
    const closed = machine.core.model.exportState();
    machine.kill();
    if (inState === 'unknown') {
      delete closed.closed;
      closed.retiredIds = [];
    }
    const state: ModelState = inState === 'listed' ? listed : closed;
    if (named !== 'none') state.closedRuns = { [id]: named === 'this' ? run : 'run-of-an-earlier-one' };
    writeFileSync(machine.statePath, JSON.stringify({ version: 1, ...state }));
    // The process has got a note only where the case says so.
    Object.assign(program, { ended: false, note: { ...(program.note as object), closing: noted !== '-', closed: noted === 'closed' } });
    expect(program.isRunning).toBe(true);

    let respond = (): void => {};
    if (answer === 'late') backend.slow.set(id, new Promise((resolve) => (respond = resolve)));
    if (answer === 'unusable') backend.silent.add(id);
    if (answer === 'gone') await program.die();
    if (told !== 'told') backend.nameless.add(id);
    if (told === 'untold first') {
      // Until it is looked for.
      const { connect } = backend;
      backend.connect = (session) => {
        if (session === id) backend.nameless.delete(id);
        return connect.call(backend, session);
      };
    }
    if (search !== 'found') backend.findError = new Error('the folder cannot be read');
    await machine.start();
    backend.findError = null;

    const isQuit = meanwhile === 'leave' || meanwhile === 'stop';
    if (isQuit) {
      const quit = machine.quit(meanwhile);
      await turn();
      respond();
      await quit;
    } else {
      if (meanwhile.startsWith('close')) await machine.call('session.close', { session: id });
      const asked = meanwhile.endsWith('reopen') ? machine.call('session.reopen', { session: id }) : null;
      await turn();
      respond();
      await asked;
    }
    if (expectedProgram === 'ended') {
      await vi.waitFor(() => expect(program.ended).toBe(true));
      // What could not be told was which process this is.
      backend.nameless.delete(id);
    }
    await turn();
    expect(program.isRunning && !program.ended).toBe(expectedProgram === 'goes on');

    // A quit shows nothing, and its last save may come before the process is gone: the next start tells.
    const isRunning = !isQuit || expectedProgram === 'ended';
    if (isQuit && isRunning) await machine.start();
    if (!isRunning) {
      expect(machine.savedSession(id) !== undefined).toBe(expectedShown !== 'not there');
    } else if (expectedShown === 'not there') {
      expect(machine.get(id)).toBeUndefined();
      expect(backend.processOf(id)).toBe(expectedProgram === 'goes on' ? program : undefined);
    } else {
      const hosted = machine.core.host.get(id)!;
      if (expectedShown !== 'exited') await hosted.whenSpawned();
      expect(machine.get(id).state).toBe(expectedShown === 'exited' ? 'exited' : 'running');
      expect(backend.processOf(id) === program).toBe(expectedShown !== 'new');
      expect(hosted.isAdopted).toBe(expectedShown === 'same');
      if (expectedShown === 'same') expect(await machine.read(id)).toContain('work');
      if (expectedShown === 'exited') expect(await machine.read(id)).toContain('may still be running');
    }
    // The other session is none of its business.
    if (isRunning) {
      expect(machine.get(other).state).toBe('running');
      machine.core.persistence.saveNow();
    }
    const saved = machine.saved() as unknown as ModelState;
    expect(saved.closedRuns).toEqual(kept === 'named' ? { [id]: run } : undefined);
    // A session that is not there can be reopened, unless nobody knew it.
    const isListedClosed = (saved.closed ?? []).some((entry) => entry.sessions.some((s) => s.id === id));
    expect(isListedClosed).toBe(expectedShown === 'not there' && inState !== 'unknown');
  });
});
