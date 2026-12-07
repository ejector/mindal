// The API server's pure parts: socket paths and `session.wait` semantics against a Model without processes.
import { describe, expect, it } from 'vitest';
import { encodeLine, MAX_SOCKET_PATH_BYTES, socketPathFor, waitForSession } from '../../src/core/api-server';
import { Model } from '../../src/core/model';
import { MAX_LINE_BYTES, MindalError, type ErrorCode } from '../../src/core/protocol';

function setup() {
  const model = new Model({ defaultCwd: '/home/u', now: () => 1000 });
  const ws = model.createWorkspace({ name: 'demo' });
  const s = model.createSession({ workspace: ws.id, name: 'worker' });
  return { model, ws, s };
}

async function expectRejects(promise: Promise<unknown>, code: ErrorCode, message?: RegExp): Promise<void> {
  const error = await promise.then(
    () => {
      throw new Error(`expected a ${code} error`);
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MindalError);
  expect((error as MindalError).code).toBe(code);
  if (message) expect((error as MindalError).message).toMatch(message);
}

function expectThrows(fn: () => unknown, code: ErrorCode): void {
  try {
    fn();
  } catch (error) {
    expect((error as MindalError).code).toBe(code);
    return;
  }
  throw new Error(`expected a ${code} error`);
}

/** Whether the promise is still pending after the current microtasks. */
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  const marker = Symbol('pending');
  const winner = await Promise.race([promise.catch(() => undefined), new Promise((r) => setImmediate(() => r(marker)))]);
  return winner === marker;
}

describe('socketPathFor', () => {
  it('uses <dataDir>/mindal.sock when it is short enough', () => {
    expect(socketPathFor('/data/mindal', 'darwin')).toBe('/data/mindal/mindal.sock');
  });

  it('falls back to a short, stable /tmp path for a long data folder', () => {
    const long = `/data/${'x'.repeat(120)}`;
    const path = socketPathFor(long, 'linux');
    expect(path).toMatch(/^\/tmp\/mindal-\d+-[0-9a-f]{12}\.sock$/);
    expect(Buffer.byteLength(path)).toBeLessThanOrEqual(MAX_SOCKET_PATH_BYTES);
    expect(socketPathFor(long, 'linux')).toBe(path);
    expect(socketPathFor(`${long}y`, 'linux')).not.toBe(path);
  });

  it('counts bytes, not characters', () => {
    const dir = `/d/${'é'.repeat(45)}`; // 90 bytes of name in 45 characters
    expect(socketPathFor(dir, 'darwin')).toMatch(/^\/tmp\//);
  });

  it('uses a random named pipe on Windows', () => {
    const a = socketPathFor('C:\\data', 'win32');
    expect(a).toMatch(/^\\\\\.\\pipe\\mindal-[0-9a-f]{16}$/);
    expect(socketPathFor('C:\\data', 'win32')).not.toBe(a);
  });
});

describe('encodeLine', () => {
  it('sends a response as one line', () => {
    expect(encodeLine({ id: 1, result: { text: 'hi' } })).toBe('{"id":1,"result":{"text":"hi"}}\n');
  });

  it('answers internal with a hint at --lines when a result would pass the line cap', () => {
    const text = 'é'.repeat(MAX_LINE_BYTES / 2); // under the cap in characters, over it in bytes
    const line = encodeLine({ id: 7, result: { text } });
    expect(JSON.parse(line)).toEqual({ id: 7, error: { code: 'internal', message: expect.stringMatching(/too large.*--lines/) } });
  });
});

describe('waitForSession: statuses', () => {
  it('resolves at once when the reported status is one of the statuses', async () => {
    const { model, s } = setup();
    model.setStatus({ session: s.id, state: 'blocked' });
    await expect(waitForSession(model, { session: s.id, statuses: ['done', 'blocked'] })).resolves.toEqual({ status: 'blocked' });
    await expect(waitForSession(model, { session: 'worker', workspace: 'demo', statuses: 'blocked' })).resolves.toEqual({ status: 'blocked' });
  });

  it('still resolves after the user has seen the status (markSeen keeps reported)', async () => {
    const { model, s } = setup();
    model.setStatus({ session: s.id, state: 'done' });
    model.markSeen({ session: s.id });
    expect(model.getSession(s.id)?.status.state).toBe('idle');
    await expect(waitForSession(model, { session: s.id, statuses: ['done'] })).resolves.toEqual({ status: 'done' });
  });

  it('waits for the next matching status set; a status cleared by agent input does not count', async () => {
    const { model, s } = setup();
    model.setStatus({ session: s.id, state: 'done' });
    model.agentInput(s.id); // the agent's next write: the old done is gone
    const wait = waitForSession(model, { session: s.id, statuses: ['done'] });
    expect(await isPending(wait)).toBe(true);
    model.setStatus({ session: s.id, state: 'working' });
    model.markSeen({ session: s.id });
    expect(await isPending(wait)).toBe(true);
    model.setStatus({ session: s.id, state: 'done', msg: 'finished' });
    await expect(wait).resolves.toEqual({ status: 'done' });
  });

  it('rejects exited when the session exits first, or has already exited', async () => {
    const { model, s } = setup();
    const wait = waitForSession(model, { session: s.id, statuses: ['done'] });
    model.setExited(s.id, 0);
    await expectRejects(wait, 'exited', /exited before reaching status done/);
    await expectRejects(waitForSession(model, { session: s.id, statuses: ['done'] }), 'exited');
  });

  it('a status reported before the exit still satisfies the wait', async () => {
    const { model, s } = setup();
    model.setStatus({ session: s.id, state: 'done' });
    model.setExited(s.id, 0);
    await expect(waitForSession(model, { session: s.id, statuses: ['done'] })).resolves.toEqual({ status: 'done' });
  });
});

describe('waitForSession: exit', () => {
  it('resolves with the exit code when the session exits, or at once if it has', async () => {
    const { model, s } = setup();
    const wait = waitForSession(model, { session: s.id, exit: true });
    expect(await isPending(wait)).toBe(true);
    model.setStatus({ session: s.id, state: 'done' });
    expect(await isPending(wait)).toBe(true);
    model.setExited(s.id, 3);
    await expect(wait).resolves.toEqual({ exitCode: 3 });
    await expect(waitForSession(model, { session: s.id, exit: true })).resolves.toEqual({ exitCode: 3 });
  });
});

describe('waitForSession: errors, timeout, cancel', () => {
  it('validates its parameters before waiting', () => {
    const { model, s } = setup();
    expectThrows(() => waitForSession(model, { session: s.id }), 'invalid_params');
    expectThrows(() => waitForSession(model, { session: s.id, statuses: ['done'], exit: true }), 'invalid_params');
    expectThrows(() => waitForSession(model, { session: s.id, statuses: [] }), 'invalid_params');
    expectThrows(() => waitForSession(model, { session: s.id, statuses: ['finished'] }), 'invalid_params');
    expectThrows(() => waitForSession(model, { session: s.id, exit: 'yes' }), 'invalid_params');
    expectThrows(() => waitForSession(model, { session: s.id, exit: true, timeoutMs: -1 }), 'invalid_params');
    // Node's timers would fire anything above 2^31-1 ms after 1 ms.
    expectThrows(() => waitForSession(model, { session: s.id, exit: true, timeoutMs: 2 ** 31 }), 'invalid_params');
    expectThrows(() => waitForSession(model, { session: 's_none', exit: true }), 'not_found');
    expectThrows(() => waitForSession(model, { session: 'worker', exit: true }), 'invalid_params');
  });

  it('times out', async () => {
    const { model, s } = setup();
    await expectRejects(waitForSession(model, { session: s.id, statuses: ['done'], timeoutMs: 20 }), 'timeout', /Timed out after 0\.02 s waiting for session s_\w+ to reach status done/);
  });

  it('rejects not_found when the session is closed while waiting', async () => {
    const { model, s } = setup();
    const wait = waitForSession(model, { session: s.id, exit: true });
    model.closeSession({ session: s.id });
    await expectRejects(wait, 'not_found', /was closed/);
  });

  it('stops listening when cancelled, finished or timed out', async () => {
    const { model, s } = setup();
    const listeners = (): number => (model as unknown as { listeners: Set<unknown> }).listeners.size;
    const before = listeners();
    const controller = new AbortController();
    const cancelled = waitForSession(model, { session: s.id, exit: true }, controller.signal);
    const finished = waitForSession(model, { session: s.id, statuses: ['working'] });
    const timedOut = waitForSession(model, { session: s.id, statuses: ['error'], timeoutMs: 10 });
    expect(listeners()).toBe(before + 3);
    controller.abort(new MindalError('internal', 'gone'));
    await expectRejects(cancelled, 'internal', /gone/);
    model.setStatus({ session: s.id, state: 'working' });
    await finished;
    await expectRejects(timedOut, 'timeout');
    expect(listeners()).toBe(before);
  });
});
