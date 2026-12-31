// Sessions of which nobody can tell for a while what runs in them, because their process is still
// looked for after a start or its connection is being made again: what the window asks before it
// closes them, and where it types Claude's commands. Over a core with a fake backend.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionId } from '../../src/core/protocol';
import { WindowBridge } from '../../src/main/bridge';
import type { CloseQuestion } from '../../src/main/lifecycle';
import type { FakeProcess } from '../fake-backend';
import { Machine, removeMachines, turn } from '../machine';

const CLAUDE_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const bridges: WindowBridge[] = [];

afterEach(async () => {
  for (const bridge of bridges.splice(0)) bridge.dispose();
  await removeMachines();
});

/** The window of a machine's core, which answers each question with Cancel. */
function open(machine: Machine): { bridge: WindowBridge; asked: string[] } {
  const asked: string[] = [];
  const confirmClose = async ({ detail, buttons }: CloseQuestion): Promise<number> => (asked.push(detail), buttons.length - 1);
  const bridge = new WindowBridge({ core: machine.core, sendEvent: () => {}, sendOutput: () => {}, pickFolder: async () => null, confirmClose });
  bridges.push(bridge);
  return { bridge, asked };
}

type Way = 'looked for after a start' | 'connected again';
const WAYS: Way[] = ['looked for after a start', 'connected again'];

/** A machine whose first session gets into that state after `prepare`; `answer` ends it. */
async function unknown(way: Way, prepare: (program: FakeProcess, machine: Machine, id: SessionId) => unknown) {
  const machine = new Machine();
  await machine.start();
  const { id, program } = machine.first();
  await prepare(program, machine, id);
  let answer!: () => void;
  machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
  if (way === 'connected again') await program.loseConnection();
  else await machine.restart();
  expect(machine.core.host.get(id)!.isUnknown).toBe(true);
  return { machine, id, program, answer, ...open(machine) };
}

describe.each(WAYS)('a session that is %s', (way) => {
  it('is closed only after the question for its program, which is waited for', async () => {
    const { bridge, asked, id, program, answer } = await unknown(way, (p) => void (p.foreground = 'vim'));
    const closing = bridge.invoke('app.closeSession', { session: id });
    await turn();
    expect(asked).toEqual([]);
    answer();
    expect(await closing).toEqual({ closed: false });
    expect(asked).toEqual(['"vim" is still running.']);
    expect(program.isRunning).toBe(true);
  });

  it('is closed without a question when nothing runs in it', async () => {
    const { bridge, asked, id, program, answer } = await unknown(way, () => {});
    const closing = bridge.invoke('app.closeSession', { session: id });
    answer();
    expect(await closing).toEqual({ closed: true });
    expect(asked).toEqual([]);
    await vi.waitFor(() => expect(program.ended).toBe(true));
  });

  it('may run a program, as the questions say when that takes too long', async () => {
    const { machine, bridge, asked, id, answer } = await unknown(way, (p) => void (p.foreground = 'vim'));
    expect([...(await machine.core.runningPrograms([id], 20))]).toEqual([[id, null]]);
    expect([...(await machine.core.programsToLose(20))]).toEqual([[id, null]]);
    const check = machine.core.runningPrograms;
    vi.spyOn(machine.core, 'runningPrograms').mockImplementation((ids) => check(ids, 20));
    expect(await bridge.invoke('app.closeSession', { session: id })).toEqual({ closed: false });
    expect(await bridge.invoke('app.closeWorkspace', { workspace: 'default' })).toEqual({ closed: false });
    await machine.call('session.create', { workspace: 'default', parent: id });
    expect(await bridge.invoke('app.closeSession', { session: id })).toEqual({ closed: false });
    expect(asked).toEqual([
      'A program may still be running.',
      'A program may still be running in session "shell".',
      'This session has 1 helper session. Close it too?\n\nA program may still be running in session "shell".',
    ]);
    answer();
  });

  it('gets no Claude command typed into a program that runs in it', async () => {
    const { machine, bridge, id, program, answer } = await unknown(way, (p) => void (p.foreground = 'vim'));
    const asking = bridge.invoke('app.newClaude', { session: id }) as Promise<{ session: SessionId }>;
    await turn();
    answer();
    const { session } = await asking;
    expect(session).not.toBe(id);
    await machine.core.host.get(session)!.whenSpawned();
    await machine.backend.processOf(session)!.prompt();
    await vi.waitFor(() => expect(machine.backend.processOf(session)!.written.join('')).toBe('claude\r'));
    expect(program.written).toEqual([]);
  });

  it('gets no Claude command either when nobody can tell in time', async () => {
    const { machine, bridge, id, program, answer } = await unknown(way, (p) => void (p.foreground = 'vim'));
    const check = machine.core.runningPrograms;
    vi.spyOn(machine.core, 'runningPrograms').mockImplementation((ids) => check(ids, 20));
    const { session } = (await bridge.invoke('app.resumeClaude', { session: id, claude: CLAUDE_ID })) as { session: SessionId };
    expect(session).not.toBe(id);
    answer();
    await turn();
    expect(program.written).toEqual([]);
  });

  it('gets the Claude command at once when it turns out to be an idle shell', async () => {
    const { bridge, id, program, answer } = await unknown(way, async (p) => {
      await p.prompt();
      await turn();
    });
    const asking = bridge.invoke('app.newClaude', { session: id });
    answer();
    expect(await asking).toEqual({ session: id });
    await vi.waitFor(() => expect(program.written.join('')).toMatch(/claude\r$/), 3_000);
  });
});

it('a session that was reopened while its old process is looked for is a new shell in which nothing runs', async () => {
  const { machine, id, answer } = await unknown('looked for after a start', (program) => void (program.foreground = 'vim'));
  await machine.call('session.close', { session: id });
  await machine.call('session.reopen', { session: id });
  expect(machine.core.host.isLookedFor(id)).toBe(true);
  expect(machine.core.host.get(id)!.isUnknown).toBe(false);
  expect(await machine.core.runningPrograms([id], 50)).toEqual(new Map());
  expect(await machine.core.programsToLose(50)).toEqual(new Map());
  answer();
  await machine.core.host.get(id)!.whenSpawned();
  expect(machine.backend.processOf(id)!.isRunning).toBe(true);
});

it('a Claude session that may still run is not resumed a second time', async () => {
  const { machine, bridge, id, answer } = await unknown('connected again', async (program, { core }, session) => {
    program.foreground = 'claude';
    core.model.setBar({ session, items: [], claudeSession: CLAUDE_ID });
  });
  const check = machine.core.runningPrograms;
  vi.spyOn(machine.core, 'runningPrograms').mockImplementation((ids) => check(ids, 20));
  expect(await bridge.invoke('app.resumeClaude', { workspace: 'default', claude: CLAUDE_ID })).toEqual({ session: id });
  answer();
});

it('who waits for a prompt since before the process was found is told when it is taken on', async () => {
  const { machine, id, answer } = await unknown('looked for after a start', async (program) => {
    await program.prompt();
    await turn();
  });
  const hosted = machine.core.host.get(id)!;
  const waits = [hosted.whenReady(1_000), hosted.whenReady(1_000, true)];
  answer();
  await Promise.all(waits);
});

it('a workspace is not asked about again when the program that may run in it becomes known', async () => {
  const { machine, id, answer } = await unknown('connected again', (p) => void (p.foreground = 'vim'));
  const check = machine.core.runningPrograms;
  vi.spyOn(machine.core, 'runningPrograms').mockImplementationOnce((ids) => check(ids, 20));
  const asked: string[] = [];
  const confirmClose = async ({ detail }: CloseQuestion): Promise<number> => {
    asked.push(detail);
    answer();
    return 0;
  };
  const bridge = new WindowBridge({ core: machine.core, sendEvent: () => {}, sendOutput: () => {}, pickFolder: async () => null, confirmClose });
  bridges.push(bridge);
  expect(await bridge.invoke('app.closeWorkspace', { workspace: 'default' })).toEqual({ closed: true });
  expect(asked).toEqual(['A program may still be running in session "shell".']);
  expect(machine.core.model.getSession(id)).toBeUndefined();
});
