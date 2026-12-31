// Reports that `mindal-host keep` kept while Mindal was closed, over a core with fake processes: what
// the start makes of them. The files are written here as the host writes them (`host/src/keep.rs`);
// the whole way from a hook on is in `tests/integration/kept-reports.test.ts`.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForSession } from '../../src/core/api-server';
import { BACKGROUND, parseKeptReport, reportsFolder } from '../../src/core/kept-reports';
import { barText } from '../../src/core/bar';
import type { ProcessEntry } from '../../src/core/process-table';
import type { SessionId } from '../../src/core/protocol';
import { AttentionWatch } from '../../src/main/attention';
import type { FakeProcess } from '../fake-backend';
import { Machine, removeMachines, turn } from '../machine';

const CLAUDE_ID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
const JOB = '9cb27d19';
const NOTIFY = 'notifications:\n  statuses: [blocked, done]\n';
const LATER = Math.floor(Date.now() / 1000) + 1000;

afterEach(async () => {
  vi.restoreAllMocks();
  await removeMachines();
});

let count = 0;
/** Keeps a report for a session, as a hook of its present program if `runId` is not another one. */
function keep(machine: Machine, name: string, report: Record<string, unknown>): string {
  const folder = reportsFolder(machine.dataDir, name);
  mkdirSync(folder, { recursive: true });
  const { kind = 'status', session = name, env = {}, ...rest } = report;
  const whole = { kind, session, at: Date.now(), hook: kind === 'status', input: {}, cwd: '/', parents: null, ...rest, env: { MINDAL_SESSION_ID: session, HOME: machine.home, ...(env as object) } };
  const path = join(folder, `${String(++count).padStart(8, '0')}-${kind as string}-1.json`);
  writeFileSync(path, JSON.stringify(whole));
  return path;
}

const bar = (cost: number, more: object = {}): Record<string, unknown> => ({ kind: 'bar', input: { session_id: CLAUDE_ID, cost: { total_cost_usd: cost } }, ...more });
const hosts = (machine: Machine): string[] => readdirSync(join(machine.dataDir, 'hosts'));
const barOf = (machine: Machine, id: SessionId): string => barText(machine.get(id).bar, Date.now() / 1000);

/** A machine whose Mindal was killed, with its first session. */
async function closed(settings = ''): Promise<{ machine: Machine; id: SessionId; program: FakeProcess; runId: string }> {
  const machine = new Machine(settings);
  await machine.start();
  const { id, program } = machine.first();
  const runId = machine.core.host.get(id)!.runId;
  await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(1));
  await turn();
  return { machine, id, program, runId };
}

describe('reports that were kept while Mindal was closed', () => {
  it('are applied in their order, with the message rules and the time of a report made then', async () => {
    const { machine, id, program, runId } = await closed();
    machine.kill();
    const at = (Math.floor(Date.now() / 1000) - 500) * 1000 + 123;
    keep(machine, id, { state: 'working', msg: 'running the tests', hook: false, input: null });
    keep(machine, id, { state: 'blocked', env: { MINDAL_RUN_ID: runId } });
    keep(machine, id, { state: 'working', at, env: { MINDAL_RUN_ID: runId } });
    await machine.start();
    expect(machine.get(id).status).toEqual({ state: 'working', msg: 'running the tests', at: (at - 123) / 1000 });
    expect(program.note).toMatchObject({ status: { state: 'working', msg: 'running the tests' }, reported: 'working' });
    expect(hosts(machine)).toEqual([]);
    // Waited for after the start.
    const waited = await waitForSession(machine.core.model, { session: id, statuses: ['working'], timeoutMs: 1000 }, new AbortController().signal);
    expect(waited).toMatchObject({ status: 'working' });
  });

  it('draw the last bar as it was drawn then, and a Claude that ended clears it', async () => {
    const { machine, id } = await closed();
    machine.kill();
    keep(machine, id, bar(0.25, { env: { ANTHROPIC_API_KEY: 'set' } }));
    await machine.start();
    expect(barOf(machine, id)).toContain('API');
    expect(barOf(machine, id)).toContain('$0.25');
    expect(machine.core.model.claudeSessionOf(id)).toBe(CLAUDE_ID);
    await turn();
    machine.kill();
    keep(machine, id, { state: 'idle', input: { session_id: CLAUDE_ID, reason: 'clear' } });
    await machine.start();
    expect(barOf(machine, id)).toContain('$0.25');
    await turn();
    machine.kill();
    keep(machine, id, { state: 'idle', input: { session_id: CLAUDE_ID, reason: 'other' } });
    await machine.start();
    expect(machine.get(id).bar).toEqual([]);
  });

  it('are dropped as today: of another program, of a run without a transcript, of an agent inside another one', async () => {
    const { machine, id } = await closed();
    machine.kill();
    const parents = (...commands: string[]): object => ({ start: 10, processes: commands.map((command, i) => ({ pid: 10 + i, ppid: 11 + i, command, args: null })) });
    const env = { MINDAL_APP_PID: '14' };
    keep(machine, id, { state: 'working', env, parents: parents('/bin/sh', 'claude', '/bin/zsh', '/bin/zsh') });
    keep(machine, id, { state: 'done', env: { MINDAL_RUN_ID: '0000000000000000' } });
    keep(machine, id, { state: 'error', input: { transcript_path: null } });
    if (process.platform !== 'win32') {
      keep(machine, id, { state: 'done', env, parents: parents('/bin/sh', 'claude', '/bin/zsh', 'claude') });
      // Its parents end without the session's process: it runs in a tmux, say.
      keep(machine, id, { state: 'done', env: { MINDAL_APP_PID: '99' }, parents: { start: 10, processes: [{ pid: 10, ppid: 1, command: 'claude', args: null }] } });
    }
    await machine.start();
    expect(machine.get(id).status.state).toBe('working');
    expect(hosts(machine)).toEqual([]);
  });

  it('raise no notification and count in the badge; the next live one is news', async () => {
    const { machine, id } = await closed(NOTIFY);
    machine.kill();
    const other = 's_none';
    keep(machine, id, { state: 'working' });
    keep(machine, id, { state: 'blocked' });
    // The process answers only after the window is there.
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    const core = await machine.start();
    const shown: string[] = [];
    let badge = 0;
    const watch = new AttentionWatch({
      sessions: () => core.model.listSessions(),
      workspaceName: () => 'default',
      settings: () => core.model.getSettings().values,
      look: () => ({ focused: false, visible: false, selected: other }) as never,
      show: (notice) => shown.push(notice.body),
      setBadge: (number) => (badge = number),
    });
    core.model.subscribe((message) => watch.onEvent(message));
    expect(badge).toBe(0);
    answer();
    await core.whenRestored();
    expect([machine.get(id).status.state, badge, shown]).toEqual(['blocked', 1, []]);
    await machine.call('session.setStatus', { session: id, state: 'done' });
    expect(shown).toHaveLength(1);
  }, 20_000);

  it('come before every live report, which waits for them', async () => {
    const { machine, id } = await closed();
    machine.kill();
    for (let i = 0; i < 50; i++) keep(machine, id, { state: i % 2 ? 'working' : 'blocked', msg: `kept ${i}`, at: LATER * 1000 });
    let answer!: () => void;
    machine.backend.slow.set(id, new Promise((resolve) => (answer = resolve)));
    const core = await machine.start();
    const seen: Array<string | null> = [];
    core.model.subscribe((message) => message.event === 'session.status' && seen.push(message.data.status.msg));
    const live = machine.call('session.setStatus', { session: id, state: 'done', msg: 'live' });
    answer();
    await live;
    expect(seen.at(-1)).toBe('live');
    expect(seen.filter((msg) => msg?.startsWith('kept'))).toEqual(Array.from({ length: 50 }, (_, i) => `kept ${i}`));
    await core.whenRestored();
    expect(machine.get(id).status).toMatchObject({ state: 'done', msg: 'live' });
  });

  it('that were written during the start are taken when they are told, but never over a live one', async () => {
    const { machine, id } = await closed();
    machine.kill();
    const at = Date.now() - 1000;
    const core = await machine.start();
    await core.whenRestored();
    keep(machine, id, { state: 'blocked', at });
    await machine.call('app.takeReports', { name: id });
    expect(machine.get(id).status.state).toBe('blocked');
    await machine.call('session.setStatus', { session: id, state: 'done' });
    keep(machine, id, { state: 'working', at });
    // Its time says nothing: the clock was set back since.
    keep(machine, id, { state: 'working', at: LATER * 1000 });
    keep(machine, id, bar(1, { at }));
    await machine.call('app.takeReports', { name: id });
    // Nobody had drawn the bar yet.
    expect([machine.get(id).status.state, barOf(machine, id).includes('$1.00')]).toEqual(['done', true]);
    expect(hosts(machine)).toEqual([]);
    await expect(machine.call('app.takeReports', { name: '../x' })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('change no status that was changed here since the start, in whichever way', async () => {
    const { machine, id } = await closed();
    const ways: Array<[how: string, change: () => Promise<unknown>, state: string, reported: string | null]> = [
      ['written to', () => machine.call('session.write', { session: id, text: 'next task' }), 'idle', null],
      ['a key pressed', () => machine.call('session.press', { session: id, key: 'enter' }), 'idle', null],
      ['opened by the user', () => machine.call('session.markSeen', { session: id }), 'idle', 'blocked'],
      ['told a status', () => machine.call('session.setStatus', { session: id, state: 'working' }), 'working', 'working'],
    ];
    for (const [how, change, state, reported] of ways) {
      machine.kill();
      const at = Date.now() - 1000;
      keep(machine, id, { state: 'blocked', at });
      const core = await machine.start();
      await core.whenRestored();
      expect(machine.get(id).status.state, how).toBe('blocked');
      await change();
      keep(machine, id, { state: 'done', at });
      await machine.call('app.takeReports', { name: id });
      expect([machine.get(id).status.state, core.model.getReported(id)], how).toEqual([state, reported]);
      expect(hosts(machine), how).toEqual([]);
      await turn();
    }
  });

  it('change the status after what changes none', async () => {
    const { machine, id } = await closed();
    machine.kill();
    const at = Date.now() - 1000;
    const core = await machine.start();
    await core.whenRestored();
    // There was nothing to see, and the bar is another matter.
    await machine.call('session.markSeen', { session: id });
    await machine.call('session.setBar', { session: id, items: [] });
    await machine.call('session.rename', { session: id, name: 'other' });
    keep(machine, id, { state: 'done', at });
    keep(machine, id, bar(1, { at }));
    await machine.call('app.takeReports', { name: id });
    expect([machine.get(id).status.state, machine.get(id).bar]).toEqual(['done', []]);
  });

  it('are as good as live ones when they were made since the start, each at its own time', async () => {
    const { machine, id } = await closed(NOTIFY);
    // One session went on without Mindal, the other one was started by it.
    machine.kill();
    const core = await machine.start();
    await core.whenRestored();
    const { id: fresh } = await machine.open();
    const events: string[] = [];
    const messages: string[] = [];
    core.model.subscribe((message) => {
      if (message.event === 'session.updated') events.push('updated');
      if (message.event === 'session.status') events.push(message.data.status.state);
    });
    const watch = new AttentionWatch({
      sessions: () => core.model.listSessions(),
      workspaceName: () => 'default',
      settings: () => core.model.getSettings().values,
      look: () => ({ focused: false, visible: false, selected: 's_none' }) as never,
      show: (notice) => messages.push(notice.body),
      setBadge: () => {},
    });
    core.model.subscribe((message) => watch.onEvent(message));
    const take = (name: string): Promise<unknown> => machine.call('app.takeReports', { name });
    const status = (one: SessionId): object => {
      const { state, msg } = machine.get(one).status;
      return { state, msg };
    };
    for (const one of [id, fresh]) {
      messages.length = events.length = 0;
      await turn();
      const early = Date.now();
      await turn();
      await machine.call('session.setStatus', { session: one, state: 'working', msg: 'live' });
      await machine.call('session.setBar', { session: one, items: [{ type: 'text', text: 'live' }] });
      await turn();
      const late = Date.now();
      // In one reading: from before the start, from before the live one, and two from after it.
      keep(machine, one, { state: 'error', at: early - 60_000 });
      keep(machine, one, { state: 'error', at: early });
      keep(machine, one, bar(1, { at: early }));
      keep(machine, one, { state: 'blocked', msg: 'first', at: late, hook: false });
      keep(machine, one, { state: 'done', msg: 'second', at: late, hook: false });
      await take(one);
      expect(status(one)).toEqual({ state: 'done', msg: 'second' });
      expect(machine.get(one).status.at).toBe(Math.floor(late / 1000));
      expect(events).toEqual(['working', 'blocked', 'done']);
      expect(messages).toHaveLength(2);
      expect(barOf(machine, one)).toBe('live');
      keep(machine, one, bar(2, { at: late }));
      await take(one);
      expect(barOf(machine, one)).toContain('$2.00');
      // One that was slower than the next, and one from before the user has looked.
      keep(machine, one, { state: 'working', at: late - 1 });
      await take(one);
      expect(status(one)).toEqual({ state: 'done', msg: 'second' });
      await turn();
      await machine.call('session.markSeen', { session: one });
      keep(machine, one, { state: 'done', at: late });
      await take(one);
      expect(status(one)).toEqual({ state: 'idle', msg: null });
      expect(hosts(machine)).toEqual([]);
    }
  });

  it('from before the start are not for a session that this Mindal has started', async () => {
    const { machine } = await closed();
    const { id } = await machine.open();
    keep(machine, id, { state: 'done', at: Date.now() - 60_000 });
    await machine.call('app.takeReports', { name: id });
    expect([machine.get(id).status.state, hosts(machine)]).toEqual(['idle', []]);
  });

  it('are applied again when Mindal is killed before their files are gone, with the same result', async () => {
    const { machine, id } = await closed();
    machine.kill();
    const reports = [{ state: 'working', msg: 'one' }, { state: 'blocked', msg: 'two' }];
    for (const report of reports) keep(machine, id, report);
    await machine.start();
    const { status } = machine.get(id);
    await turn();
    machine.kill();
    // As if they were still there; of two the first goes first.
    keep(machine, id, { ...reports[1], at: status.at * 1000 });
    await machine.start();
    expect(machine.get(id).status).toEqual(status);
  });

  it('go with their session: closed, being ended, or without its process', async () => {
    const { machine, id, program } = await closed();
    const ending = await machine.open();
    const dead = await machine.open();
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(3));
    machine.core.host.get(ending.id)!.announceEnd();
    await turn();
    machine.kill();
    await dead.program.die();
    for (const name of [id, ending.id, dead.id, 's_gone']) keep(machine, name, { state: 'blocked' });
    const core = await machine.start();
    await core.whenRestored();
    expect([id, ending.id, dead.id].map((one) => machine.get(one).status.state)).toEqual(['blocked', 'idle', 'idle']);
    expect(hosts(machine)).toEqual([]);
    expect(program.ended).toBe(false);
    keep(machine, id, { state: 'done' });
    await machine.call('session.close', { session: id });
    await vi.waitFor(() => expect(hosts(machine)).toEqual([]));
  });

  it('wait for the next start when the process of their session does not answer', async () => {
    const { machine, id } = await closed();
    machine.kill();
    keep(machine, id, { state: 'blocked' });
    machine.backend.silent.add(id);
    const core = await machine.start();
    await core.whenRestored();
    expect(hosts(machine)).toEqual([`${id}.reports`]);
    machine.kill();
    machine.backend.silent.clear();
    await machine.start();
    expect(machine.get(id).status.state).toBe('blocked');
  });

  it('of a session that the state does not know come back with it', async () => {
    const { machine, id } = await closed();
    machine.kill();
    keep(machine, id, { state: 'done', msg: 'found' });
    writeFileSync(machine.statePath, JSON.stringify({ ...machine.saved(), sessions: [], workspaces: [] }));
    await machine.start();
    expect(machine.get(id).status).toMatchObject({ state: 'done', msg: 'found' });
  });

  it('of a background Claude session go to those that show it now', async () => {
    const { machine, id, program } = await closed();
    const other = await machine.open();
    const slow = await machine.open();
    await vi.waitFor(() => expect(machine.saved().sessions).toHaveLength(3));
    await turn();
    machine.kill();
    for (const one of [program, slow.program]) one.foreground = 'claude';
    const table: ProcessEntry[] = [program, slow.program].map((one, i) => ({ pid: 500 + i, ppid: one.programPid!, commandLine: `claude attach ${JOB}` }));
    const env = { CLAUDE_JOB_DIR: `/c/jobs/${JOB}`, MINDAL_RUN_ID: 'old' };
    keep(machine, BACKGROUND, { session: id, state: 'blocked', input: { session_id: CLAUDE_ID }, env });
    keep(machine, BACKGROUND, { session: id, ...bar(0.5), env });
    // A claude that runs inside the background one.
    keep(machine, BACKGROUND, { session: id, state: 'done', input: { session_id: CLAUDE_ID.replace('9', '8') }, env });
    let answer!: () => void;
    machine.backend.slow.set(slow.id, new Promise((resolve) => (answer = resolve)));
    const core = await machine.start({ processTable: { read: async () => table, readFresh: async () => table, clear: () => {} } });
    expect(machine.get(id).status.state).toBe('blocked');
    await machine.call('session.setStatus', { session: id, state: 'working' });
    answer();
    await core.whenRestored();
    // The live one stays, though the kept ones were read again for the others.
    expect([id, other.id, slow.id].map((one) => machine.get(one).status.state)).toEqual(['working', 'idle', 'blocked']);
    expect([id, other.id, slow.id].map((one) => barOf(machine, one).includes('$0.50'))).toEqual([true, false, true]);
    expect(hosts(machine)).toEqual([]);
  }, 20_000);

  it('that hold no report are removed', async () => {
    const { machine, id } = await closed();
    machine.kill();
    keep(machine, id, { state: 'done' });
    for (const content of ['', '{', '[]', '{"kind":"other"}']) writeFileSync(keep(machine, id, {}), content);
    keep(machine, id, { state: 'thinking' });
    const core = await machine.start();
    await core.whenRestored();
    expect(machine.get(id).status.state).toBe('done');
    expect(existsSync(reportsFolder(machine.dataDir, id))).toBe(false);
  });
});

describe('parseKeptReport', () => {
  it('takes what it knows and leaves out the rest', () => {
    const report = parseKeptReport('/p', JSON.stringify({ kind: 'status', session: 's_1', at: 1999, state: 'done', msg: 5, hook: 'yes', input: [], env: { A: '1', B: 2 }, parents: { start: 1 } }));
    expect(report).toEqual({ path: '/p', kind: 'status', session: 's_1', at: 1999, state: 'done', msg: undefined, hook: false, input: undefined, env: { A: '1' }, cwd: null, parents: null });
  });
});
