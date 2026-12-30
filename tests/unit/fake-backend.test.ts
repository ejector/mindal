// What only the fake backend can do: what goes wrong with a session's process, said by a test.
// What it has in common with the real one is checked in tests/integration/session-backend.test.ts.
import { describe, expect, it } from 'vitest';
import type { SessionProcess } from '../../src/core/session-backend';
import { FakeBackend } from '../fake-backend';

const START = { id: 's_test', program: '/bin/sh', cols: 40, rows: 5 };

function log(session: SessionProcess): string[] {
  const events: string[] = [];
  session.listen({
    onOutput: (text) => events.push(text),
    onResync: () => events.push('resync'),
    onExit: ({ code, signal }) => events.push(`exit ${code} ${signal}`),
    onClosed: () => events.push('closed'),
  });
  return events;
}

async function start(backend = new FakeBackend()) {
  const session = await backend.start(START);
  const events = log(session);
  await session.sync();
  return { backend, session, events, fake: backend.last() };
}

describe('the fake backend', () => {
  it('has the process at once and reports from then on without delay', async () => {
    const backend = new FakeBackend();
    const starting = backend.start(START);
    void backend.last().output('early ');
    const session = await starting;
    const events = log(session);
    await session.sync();
    expect(events).toEqual(['early ']);
    await backend.last().output('now');
    void backend.last().output(' and then');
    expect(events).toEqual(['early ', 'now', ' and then']);
    session.input('typed');
    session.resize(50, 6);
    expect([backend.last().written, backend.last().sizes, backend.last().text()]).toEqual([['typed'], [[50, 6]], 'early now and then']);
  });

  it('drops output until the screen is asked for', async () => {
    const { session, events, fake } = await start();
    await fake.dropOutput();
    await fake.output('lost');
    expect((await session.screen()).data).toContain('lost');
    await fake.output('seen');
    expect(events).toEqual(['resync', 'seen']);
  });

  it('lets a program ignore a signal', async () => {
    const { session, events, fake } = await start();
    fake.ignoresSignals = true;
    await session.kill('SIGHUP');
    expect(events).toEqual([]);
    await session.kill('SIGKILL');
    await fake.output('nothing more');
    session.input('nobody reads this');
    expect([events, fake.signals, fake.written]).toEqual([['exit 0 9'], ['SIGHUP', 'SIGKILL'], []]);
  });

  it('loses the connection, or the process', async () => {
    const { backend, session, events, fake } = await start();
    await fake.loseConnection();
    await expect(session.readText()).rejects.toMatchObject({ kind: 'closed' });
    const again = (await backend.connect('s_test'))!.process!;
    const later = log(again);
    await fake.die();
    await expect(again.sync()).rejects.toMatchObject({ kind: 'closed' });
    expect([events, later]).toEqual([['closed'], ['closed']]);
    expect(await backend.connect('s_test')).toBeNull();
  });

  it('answers no question that waits when Mindal leaves', async () => {
    const { session } = await start();
    const answer = expect(session.readText()).rejects.toMatchObject({ kind: 'closed' });
    await session.leave();
    await answer;
  });

  it('has sessions without a process, without a program and without an answer', async () => {
    const { backend } = await start();
    backend.silent.add('s_test');
    const found = await backend.connect('s_test');
    expect(found).toMatchObject({ process: null, reason: 'its process does not answer' });
    if (found?.process === null) await found.kill();
    expect(await backend.find()).toEqual([]);

    backend.programError = 'no such file';
    const failed = await backend.start({ ...START, text: 'earlier' });
    expect(failed.facts).toMatchObject({ programPid: null, failed: 'no such file', exit: null });
    log(failed);
    expect(await failed.readText()).toBe('earlier');
    await failed.end();
    backend.startError = new Error('no mindal-host');
    await expect(backend.start(START)).rejects.toThrow('no mindal-host');
    backend.findError = new Error('no access');
    await expect(backend.find()).rejects.toThrow('no access');
  });
});
