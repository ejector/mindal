// The agent API over a real unix socket, with the core on real node-pty and a clean bash:
// request/response, errors, the event stream, waits, the socket's mode, stale and live sockets,
// shutdown, the shim and the bundled run-core.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../src/core/api-server';
import { startCore, type Core, type CoreOptions } from '../../src/core/core';
import { Model } from '../../src/core/model';
import { encodeMessage, NdjsonDecoder, SOCKET_PATH_FILE, type EventMessage, type Response, type Session, type Workspace } from '../../src/core/protocol';
import { sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
const SHELL = '/bin/bash --noprofile --norc';
const repoRoot = join(import.meta.dirname, '..', '..');
// Short root: the socket path must stay below the unix limit. realpath: macOS's /private/var.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-api-')));
const home = join(root, 'home');
mkdirSync(home);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const started: Core[] = [];
const clients: Client[] = [];
let counter = 0;

function newDataDir(): string {
  const dir = join(root, `d${++counter}`);
  mkdirSync(dir);
  return dir;
}

async function start(dataDir = newDataDir(), extra: Partial<CoreOptions> = {}): Promise<Core> {
  const core = await startCore({
    dataDir,
    home,
    shellOverride: SHELL,
    shellEnv: { ...sanitizedEnv(), PS1: '$ ' },
    loginEnv: sanitizedEnv(),
    host: { killGraceMs: 300 },
    api: true,
    ...extra,
  });
  started.push(core);
  return core;
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const core of started.splice(0)) await core.shutdown();
});

/** A minimal NDJSON client: numbered requests, answers by id, events in order. */
class Client {
  readonly events: EventMessage[] = [];
  readonly unmatched: Response[] = [];
  private nextId = 1;
  private readonly waiting = new Map<number | string, (response: Response) => void>();
  readonly closed: Promise<void>;

  private constructor(readonly socket: Socket) {
    const decoder = new NdjsonDecoder({
      onMessage: (value) => {
        const message = value as Response & Partial<EventMessage>;
        if (message.event) this.events.push(message as unknown as EventMessage);
        else {
          const resolve = message.id === null ? undefined : this.waiting.get(message.id);
          if (resolve) {
            this.waiting.delete(message.id!);
            resolve(message);
          } else this.unmatched.push(message);
        }
      },
      onError: (error) => {
        throw new Error(`bad line from the server: ${JSON.stringify(error)}`);
      },
    });
    socket.on('data', (chunk: Buffer) => decoder.push(chunk));
    this.closed = new Promise((resolve) => socket.on('close', () => resolve()));
  }

  static connect(path: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      socket.once('error', reject);
      socket.once('connect', () => {
        const client = new Client(socket);
        clients.push(client);
        resolve(client);
      });
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<Response> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.socket.write(encodeMessage({ id, method, params }));
    });
  }

  /** The result, or throws with the error code. */
  async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const response = await this.request(method, params);
    if ('error' in response) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result as T;
  }

  writeRaw(text: string): void {
    this.socket.write(text);
  }

  close(): void {
    this.socket.destroy();
  }
}

async function readText(client: Client, session: string): Promise<string> {
  return (await client.call<{ text: string }>('session.read', { session })).text;
}

async function waitForText(client: Client, session: string, needle: RegExp): Promise<void> {
  await vi.waitFor(
    async () => {
      const text = await readText(client, session);
      if (!needle.test(text)) throw new Error(`${String(needle)} not in:\n${text}`);
    },
    { timeout: 10_000, interval: 25 },
  );
}

async function pendingAfter(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const marker = Symbol('pending');
  return (await Promise.race([promise, new Promise((r) => setTimeout(() => r(marker), ms))])) === marker;
}

describe.runIf(posix)('API server (real socket, real node-pty)', () => {
  it('listens on <dataDir>/mindal.sock with mode 0600 and writes socket-path', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir);
    expect(core.socketPath).toBe(join(dataDir, 'mindal.sock'));
    const stat = statSync(core.socketPath);
    expect(stat.isSocket()).toBe(true);
    // The final mode only: the chmod after the bind sets it either way, so this cannot tell
    // whether the socket was reachable by others before the chmod (umask / private folder).
    expect(stat.mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dataDir, SOCKET_PATH_FILE), 'utf8')).toBe(`${core.socketPath}\n`);
    expect(statSync(join(dataDir, SOCKET_PATH_FILE)).mode & 0o777).toBe(0o600);
  });

  it('shows a diff whose text is in no event, no list and no saved state', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir);
    const client = await Client.connect(core.socketPath);
    const watcher = await Client.connect(core.socketPath);
    await watcher.call('events.subscribe');
    const [session] = await client.call<Session[]>('session.list');
    // Several MB in one request, as a large change has.
    const lines = 60_000;
    const diff = `diff --git a/a.ts b/a.ts\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,${lines} @@\n${'+const secret = "a line of the diff";\n'.repeat(lines)}`;
    const viewer = { kind: 'diff', target: 'My changes', js: false, revision: 1, line: null, column: null };
    expect((await client.call<Session>('view.diff', { session: session!.id, diff, title: 'My changes' })).viewer).toEqual(viewer);
    const page = await core.viewerResponse(`${core.viewerFrameUrl(session!.id)}?diff`);
    expect((page.body as Buffer).toString('utf8') === diff).toBe(true);
    const listed = await client.call<Session[]>('session.list');
    expect(listed[0]!.viewer).toEqual(viewer);
    await vi.waitFor(() => expect(watcher.events.find((event) => event.event === 'session.viewer')?.data).toMatchObject({ id: session!.id, viewer }));
    expect(await client.request('view.diff', { session: session!.id, diff: 'no diff' })).toMatchObject({ error: { code: 'invalid_params', message: expect.stringContaining('is not a diff') } });
    expect(await client.request('view.diff', { session: session!.id })).toMatchObject({ error: { code: 'invalid_params' } });
    await core.shutdown();
    expect(JSON.stringify([listed, watcher.events])).not.toContain('secret');
    const saved = readFileSync(join(dataDir, 'state.json'), 'utf8');
    expect(saved).toContain(session!.id);
    expect(saved).not.toMatch(/secret|My changes/);
  });

  it('answers requests with results, concurrently on one connection', async () => {
    const core = await start();
    const client = await Client.connect(core.socketPath);
    expect(await client.request('app.ping')).toEqual({ id: 1, result: { pong: true } });
    const [ws] = await client.call<Workspace[]>('workspace.list');
    expect(ws).toMatchObject({ name: 'default', cwd: home });
    const session = await client.call<Session>('session.create', { workspace: ws!.id, name: 'worker' });
    // A long wait does not hold up later requests on the same connection.
    const wait = client.request('session.wait', { session: session.id, statuses: ['done'] });
    expect(await client.call('app.ping')).toEqual({ pong: true });
    await client.call('session.setStatus', { session: session.id, state: 'done' });
    expect(await wait).toMatchObject({ result: { status: 'done' } });
  });

  it('answers errors with codes', async () => {
    const core = await start();
    const client = await Client.connect(core.socketPath);
    expect(await client.request('nope.nothing')).toEqual({ id: 1, error: { code: 'invalid_params', message: 'Unknown method: nope.nothing' } });
    expect(await client.request('session.read', { session: 's_zzzz' })).toMatchObject({ error: { code: 'not_found' } });
    expect(await client.request('session.read', { session: 'shell' })).toMatchObject({ error: { code: 'invalid_params' } });
    await client.call('workspace.create', { name: 'twin', cwd: home });
    await client.call('workspace.create', { name: 'twin', cwd: home });
    expect(await client.request('session.list', { workspace: 'twin' })).toMatchObject({ error: { code: 'ambiguous' } });
    expect(await client.request('session.wait', { session: 's_zzzz', exit: true })).toMatchObject({ error: { code: 'not_found' } });

    // Malformed lines: answered with id null (or the request's id when it has one), the connection stays.
    client.writeRaw('{not json\n');
    client.writeRaw(`${JSON.stringify({ id: 77, params: {} })}\n`);
    await vi.waitFor(() => expect(client.unmatched).toHaveLength(2));
    expect(client.unmatched[0]).toMatchObject({ id: null, error: { code: 'invalid_params', message: expect.stringMatching(/^Invalid JSON/) } });
    expect(client.unmatched[1]).toMatchObject({ id: 77, error: { code: 'invalid_params', message: expect.stringMatching(/^Invalid request/) } });
    expect(await client.call('app.ping')).toEqual({ pong: true });
  });

  it('answers session.get with the session, by ID or by name with its workspace', async () => {
    const core = await start();
    const client = await Client.connect(core.socketPath);
    const ws = await client.call<Workspace>('workspace.create', { name: 'getter', cwd: home });
    const session = await client.call<Session>('session.create', { workspace: ws.id, name: 'worker' });
    await client.call('session.setBar', { session: session.id, items: [{ type: 'text', text: 'Max 5x' }] });
    expect(await client.call('session.get', { session: session.id })).toMatchObject({ id: session.id, bar: [{ type: 'text', text: 'Max 5x' }] });
    expect(await client.call('session.get', { session: 'worker', workspace: 'getter' })).toMatchObject({ id: session.id, workspace: ws.id });
    expect(await client.request('session.get', {})).toMatchObject({ error: { code: 'invalid_params' } });
    expect(await client.request('session.get', { session: 's_zzzz' })).toMatchObject({ error: { code: 'not_found' } });
    expect(await client.request('session.get', { session: 'nobody', workspace: 'getter' })).toMatchObject({ error: { code: 'not_found' } });
    // Session names are unique in a workspace; a workspace name need not be.
    await client.call('workspace.create', { name: 'getter', cwd: home });
    expect(await client.request('session.get', { session: 'worker', workspace: 'getter' })).toMatchObject({ error: { code: 'ambiguous' } });
  });

  it('places session.create {splitOf} as the window splits that session, owned by its parent or the user', async () => {
    const core = await start();
    const client = await Client.connect(core.socketPath);
    const ws = await client.call<Workspace>('workspace.create', { name: 'splits', cwd: home });
    const lead = await client.call<Session>('session.create', { workspace: ws.id, name: 'lead' });
    const w = await client.call<Session>('session.create', { workspace: ws.id, name: 'w', parent: lead.id, owner: lead.id });
    await client.call('session.create', { workspace: ws.id, name: 'z' });
    // A top-level session: right after its block, owned by the user, whatever owner is sent.
    const top = await client.call<Session>('session.create', { workspace: ws.id, name: 'top', splitOf: lead.id, owner: w.id });
    expect(top).toMatchObject({ parent: null, owner: 'user', userInput: 'unlocked', splitPlace: 2 });
    // A child: its parent's child right after its block, owned by that parent.
    const sub = await client.call<Session>('session.create', { workspace: ws.id, name: 'sub', splitOf: 'w', owner: w.id });
    expect(sub).toMatchObject({ parent: lead.id, owner: lead.id, userInput: 'locked', splitPlace: 2 });
    const names = (await client.call<Session[]>('session.list', { workspace: ws.id })).map((s) => s.name);
    expect(names).toEqual(['lead', 'w', 'sub', 'top', 'z']);
  });

  it('answers a client that half-closes after its request', async () => {
    const core = await start();
    const text = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(core.socketPath);
      let data = '';
      socket.on('data', (chunk) => (data += chunk.toString()));
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
      socket.end(encodeMessage({ id: 'a', method: 'app.ping' }));
    });
    expect(JSON.parse(text)).toEqual({ id: 'a', result: { pong: true } });
  });

  it('streams events after the subscribe answer, filtered by workspace', async () => {
    const core = await start();
    const all = await Client.connect(core.socketPath);
    const one = await Client.connect(core.socketPath);
    const agent = await Client.connect(core.socketPath);
    expect(await all.call('events.subscribe')).toEqual({ subscribed: true });
    const demo = await agent.call<Workspace>('workspace.create', { name: 'demo', cwd: home });
    const other = await agent.call<Workspace>('workspace.create', { name: 'other', cwd: home });
    expect(await one.call('events.subscribe', { workspace: 'demo' })).toEqual({ subscribed: true });
    expect(await one.request('events.subscribe', { workspace: 'missing' })).toMatchObject({ error: { code: 'not_found' } });

    const s = await agent.call<Session>('session.create', { workspace: demo.id, name: 'worker' });
    await agent.call('session.create', { workspace: other.id, name: 'elsewhere' });
    await agent.call('session.setStatus', { session: s.id, state: 'working', msg: 'busy' });

    await vi.waitFor(() => expect(one.events.map((e) => e.event)).toContain('session.status'));
    expect(one.events.map((e) => e.event)).toEqual(['session.created', 'workspace.updated', 'session.status']);
    expect(one.events[2]).toMatchObject({ event: 'session.status', data: { id: s.id, status: { state: 'working', msg: 'busy' } } });
    expect(one.events.every((e) => (e.event.startsWith('workspace.') ? (e.data as { id: string }).id : (e.data as Session).workspace) === demo.id)).toBe(true);

    await vi.waitFor(() => expect(all.events.filter((e) => e.event === 'session.created')).toHaveLength(2));
    expect(all.events[0]).toMatchObject({ event: 'workspace.created', data: { name: 'demo' } });
  });

  it('moves through workspace.move and session.move, and passes workspaces.reordered to a workspace subscription', async () => {
    const core = await start();
    const one = await Client.connect(core.socketPath);
    const agent = await Client.connect(core.socketPath);
    const demo = await agent.call<Workspace>('workspace.create', { name: 'demo', cwd: home });
    await agent.call<Workspace>('workspace.create', { name: 'other', cwd: home });
    await agent.call('session.create', { workspace: demo.id, name: 'a' });
    await agent.call('session.create', { workspace: demo.id, name: 'b' });
    expect(await one.call('events.subscribe', { workspace: 'demo' })).toEqual({ subscribed: true });

    expect(await agent.call('workspace.move', { workspace: 'demo', to: 'last' })).toMatchObject({ name: 'demo', position: 3 });
    expect(await agent.call('session.move', { session: 'b', workspace: 'demo', to: 1 })).toMatchObject({ name: 'b', position: 1 });
    await vi.waitFor(() => {
      const names = one.events.map((e) => e.event);
      expect(names).toContain('workspaces.reordered');
      expect(names).toContain('workspace.updated');
    });
    const reordered = one.events.find((e) => e.event === 'workspaces.reordered');
    expect((reordered?.data as { order: string[] }).order).toHaveLength(3);
  });

  it('moves a session to another workspace: the events of each subscription, and a pending wait that goes on', async () => {
    const core = await start();
    const [everything, old, target, agent] = await Promise.all([0, 1, 2, 3].map(() => Client.connect(core.socketPath)));
    const a = await agent!.call<Workspace>('workspace.create', { name: 'old', cwd: home });
    const b = await agent!.call<Workspace>('workspace.create', { name: 'target', cwd: home });
    const s = await agent!.call<Session>('session.create', { workspace: a.id, name: 'worker' });
    const child = await agent!.call<Session>('session.create', { workspace: a.id, name: 'child', parent: s.id });
    await everything!.call('events.subscribe', {});
    await old!.call('events.subscribe', { workspace: 'old' });
    await target!.call('events.subscribe', { workspace: 'target' });
    const wait = agent!.request('session.wait', { session: 'worker', workspace: 'old', statuses: ['done'] });
    expect(await pendingAfter(wait, 100)).toBe(true);

    const moved = await agent!.call<Session & { position: number }>('session.move', { session: 'worker', workspace: 'old', toWorkspace: 'target' });
    expect(moved).toMatchObject({ id: s.id, workspace: b.id, parent: null, position: 1 });
    const left = (e: EventMessage): boolean => e.event === 'workspace.updated' && e.data.id === a.id && e.data.sessions.length === 0;
    await vi.waitFor(() => {
      expect(everything!.events.some(left)).toBe(true);
      expect(old!.events.some(left)).toBe(true);
      expect(target!.events.filter((e) => e.event === 'session.updated' && e.data.id === child.id)).not.toHaveLength(0);
    });
    // The shells may announce their titles between: only the events of the move matter here.
    const order = everything!.events
      .filter((e) => e.event === 'workspace.updated' || (e.event === 'session.updated' && e.data.workspace === b.id))
      .map((e) => (e.data as { id: string }).id);
    expect(order.slice(0, 3)).toEqual([b.id, s.id, child.id]);
    expect(order).toContain(a.id);
    expect(old!.events.every((e) => (e.event.startsWith('workspace.') ? (e.data as { id: string }).id : (e.data as Session).workspace) === a.id)).toBe(true);
    expect(target!.events[0]).toMatchObject({ event: 'workspace.updated', data: { id: b.id, sessions: [s.id, child.id] } });

    expect(await pendingAfter(wait, 100)).toBe(true);
    await agent!.call('session.setStatus', { session: s.id, state: 'done' });
    expect(await wait).toMatchObject({ result: { status: 'done' } });
    expect(await agent!.request('session.get', { session: s.id, workspace: 'old' })).toMatchObject({
      error: { code: 'not_found', message: `Session ${s.id} is not in workspace old: it is in target (${b.id})` },
    });
  });

  it('passes session.bar to a workspace subscription only for its own workspace, and never wakes a wait', async () => {
    const core = await start();
    const one = await Client.connect(core.socketPath);
    const agent = await Client.connect(core.socketPath);
    const demo = await agent.call<Workspace>('workspace.create', { name: 'demo', cwd: home });
    const other = await agent.call<Workspace>('workspace.create', { name: 'other', cwd: home });
    const s = await agent.call<Session>('session.create', { workspace: demo.id, name: 'worker' });
    const elsewhere = await agent.call<Session>('session.create', { workspace: other.id, name: 'elsewhere' });
    expect(await one.call('events.subscribe', { workspace: 'demo' })).toEqual({ subscribed: true });

    const wait = agent.request('session.wait', { session: s.id, statuses: ['done'] });
    const items = [{ type: 'text', text: 'Max 5x' }];
    await agent.call('session.setBar', { session: elsewhere.id, items });
    await agent.call('session.setBar', { session: s.id, items });
    await vi.waitFor(() => expect(one.events.map((e) => e.event)).toContain('session.bar'));
    // The shells may still announce their titles: only the bar events matter here.
    expect(one.events.filter((e) => e.event === 'session.bar')).toEqual([{ event: 'session.bar', data: expect.objectContaining({ id: s.id, bar: items }) }]);
    expect(await pendingAfter(wait, 200)).toBe(true);
    await agent.call('session.setStatus', { session: s.id, state: 'done' });
    expect(await wait).toMatchObject({ result: { status: 'done' } });
  });

  it('waits for a status: already reported, still reported after markSeen, cleared by write', async () => {
    const core = await start();
    const client = await Client.connect(core.socketPath);
    const [shell] = await client.call<Session[]>('session.list');
    const id = shell!.id;

    await client.call('session.setStatus', { session: id, state: 'done' });
    await client.call('session.markSeen', { session: id }); // the user looked at it
    expect(await client.call('session.wait', { session: id, statuses: ['done', 'blocked'] })).toEqual({ status: 'done' });

    // The agent's next write clears the old done: a new wait waits for a new one.
    await client.call('session.write', { session: id, text: 'echo next' });
    const wait = client.request('session.wait', { session: id, statuses: ['done'] });
    expect(await pendingAfter(wait, 300)).toBe(true);
    await client.call('session.setStatus', { session: id, state: 'working' });
    expect(await pendingAfter(wait, 100)).toBe(true);
    await client.call('session.setStatus', { session: id, state: 'done' });
    expect(await wait).toMatchObject({ result: { status: 'done' } });
  });

  it('waits for the exit of an exec session, and answers at once once it has exited', async () => {
    const core = await start();
    const client = await Client.connect(core.socketPath);
    const [ws] = await client.call<Workspace[]>('workspace.list');
    const s = await client.call<Session>('session.create', { workspace: ws!.id, exec: "sh -c 'sleep 0.3; exit 3'" });
    expect(await client.call('session.wait', { session: s.id, exit: true, timeoutMs: 10_000 })).toEqual({ exitCode: 3 });
    expect(await client.call('session.wait', { session: s.id, exit: true })).toEqual({ exitCode: 3 });
    expect(await client.request('session.wait', { session: s.id, statuses: ['done'] })).toMatchObject({ error: { code: 'exited' } });

    // A shell session: its exit code once the shell exits.
    const sh = await client.call<Session>('session.create', { workspace: ws!.id });
    const wait = client.request('session.wait', { session: sh.id, exit: true });
    await client.call('session.write', { session: sh.id, text: 'exit 5' });
    await client.call('session.press', { session: sh.id, key: 'enter' });
    expect(await wait).toMatchObject({ result: { exitCode: 5 } });
  });

  it('times out a wait', async () => {
    const core = await start();
    const client = await Client.connect(core.socketPath);
    const [shell] = await client.call<Session[]>('session.list');
    const started = Date.now();
    const response = await client.request('session.wait', { session: shell!.id, statuses: ['done'], timeoutMs: 200 });
    expect(response).toMatchObject({ error: { code: 'timeout', message: expect.stringMatching(/Timed out after 0\.2 s/) } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
  });

  it('answers pending waits with "shutting down" and removes the socket and socket-path at shutdown', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir);
    const client = await Client.connect(core.socketPath);
    const [shell] = await client.call<Session[]>('session.list');
    const wait = client.request('session.wait', { session: shell!.id, statuses: ['done'] });
    expect(await pendingAfter(wait, 50)).toBe(true);
    await core.shutdown();
    started.splice(started.indexOf(core), 1);
    expect(await wait).toMatchObject({ error: { code: 'internal', message: 'Mindal is shutting down' } });
    await client.closed;
    expect(existsSync(core.socketPath)).toBe(false);
    expect(existsSync(join(dataDir, SOCKET_PATH_FILE))).toBe(false);
  });

  it('answers a request still running (a write waiting for readiness) with "shutting down" at shutdown', async () => {
    // An exec session that prints nothing becomes ready only after a minute.
    const core = await start(undefined, { host: { killGraceMs: 300, readyQuietMs: 60_000, execReadyMaxMs: 60_000 } });
    const client = await Client.connect(core.socketPath);
    const [ws] = await client.call<Workspace[]>('workspace.list');
    const s = await client.call<Session>('session.create', { workspace: ws!.id, exec: 'sleep 30' });
    const write = client.request('session.write', { session: s.id, text: 'hello' });
    expect(await pendingAfter(write, 300)).toBe(true);
    await core.shutdown();
    started.splice(started.indexOf(core), 1);
    expect(await write).toMatchObject({ id: 3, error: { code: 'internal', message: 'Mindal is shutting down' } });
    await client.closed;
    expect(client.unmatched).toEqual([]); // the write's late result is dropped
  });

  it('answers a pending wait of a client that half-closed after sending it', async () => {
    const core = await start();
    const agent = await Client.connect(core.socketPath);
    const [shell] = await agent.call<Session[]>('session.list');
    const socket = createConnection(core.socketPath);
    let data = '';
    socket.on('data', (chunk) => (data += chunk.toString()));
    const ended = new Promise<void>((resolve) => socket.on('end', () => resolve()));
    socket.end(encodeMessage({ id: 'w', method: 'session.wait', params: { session: shell!.id, statuses: ['done'] } }));
    expect(await pendingAfter(ended, 200)).toBe(true);
    await agent.call('session.setStatus', { session: shell!.id, state: 'done' });
    await ended;
    socket.destroy();
    expect(JSON.parse(data)).toEqual({ id: 'w', result: { status: 'done' } });
  });

  it('answers a wait on a session closed meanwhile with not_found', async () => {
    const core = await start();
    const client = await Client.connect(core.socketPath);
    const [ws] = await client.call<Workspace[]>('workspace.list');
    const s = await client.call<Session>('session.create', { workspace: ws!.id });
    const wait = client.request('session.wait', { session: s.id, exit: true });
    expect(await pendingAfter(wait, 50)).toBe(true);
    await client.call('session.close', { session: s.id });
    expect(await wait).toMatchObject({ error: { code: 'not_found', message: `Session ${s.id} was closed` } });
  });

  it('cancels the waits of a client that disconnects', async () => {
    const core = await start();
    // Count the Model listeners a wait adds and removes.
    let listeners = 0;
    const subscribe = core.model.subscribe.bind(core.model);
    vi.spyOn(core.model, 'subscribe').mockImplementation((listener) => {
      listeners++;
      const unsubscribe = subscribe(listener);
      return () => {
        listeners--;
        unsubscribe();
      };
    });
    const client = await Client.connect(core.socketPath);
    const [shell] = await client.call<Session[]>('session.list');
    void client.request('session.wait', { session: shell!.id, statuses: ['done'] });
    void client.request('session.wait', { session: shell!.id, exit: true });
    await vi.waitFor(() => expect(listeners).toBe(2));
    // The client's exit looks like a half-close (FIN) until the server's probe line fails.
    client.close();
    await vi.waitFor(() => expect(listeners).toBe(0), { timeout: 5000, interval: 50 });
  });

  it('replaces the first event subscription of a connection with the second', async () => {
    const core = await start();
    const subscriber = await Client.connect(core.socketPath);
    const agent = await Client.connect(core.socketPath);
    const demo = await agent.call<Workspace>('workspace.create', { name: 'demo', cwd: home });
    const other = await agent.call<Workspace>('workspace.create', { name: 'other', cwd: home });
    expect(await subscriber.call('events.subscribe')).toEqual({ subscribed: true });
    expect(await subscriber.call('events.subscribe', { workspace: 'demo' })).toEqual({ subscribed: true });
    await agent.call('session.create', { workspace: other.id, name: 'elsewhere' });
    const s = await agent.call<Session>('session.create', { workspace: demo.id, name: 'worker' });
    await vi.waitFor(() => expect(subscriber.events.map((e) => e.event)).toContain('workspace.updated'));
    // Only the second subscription's events, each once.
    expect(subscriber.events.map((e) => e.event)).toEqual(['session.created', 'workspace.updated']);
    expect(subscriber.events[0]).toMatchObject({ data: { id: s.id } });
  });

  it('drops a subscriber whose unread output passes 16 MiB, and keeps serving the others', async () => {
    const core = await start();
    const subscriber = await Client.connect(core.socketPath);
    const agent = await Client.connect(core.socketPath);
    const [shell] = await agent.call<Session[]>('session.list');
    expect(await subscriber.call('events.subscribe')).toEqual({ subscribed: true });
    subscriber.socket.pause(); // stops reading: the server's output to it piles up
    const msg = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 20; i++) await agent.call('session.setStatus', { session: shell!.id, state: 'working', msg });
    subscriber.socket.resume();
    await subscriber.closed;
    expect(subscriber.events.length).toBeLessThan(20);
    expect(await agent.call('app.ping')).toEqual({ pong: true });
  });

  it('removes a stale socket left by a crash and listens again', async () => {
    const dataDir = newDataDir();
    const path = join(dataDir, 'mindal.sock');
    // A process that listens and is killed leaves its socket file behind.
    const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`], {
      env: sanitizedEnv(),
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve) => createInterface({ input: child.stdout! }).once('line', resolve));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    expect(statSync(path).isSocket()).toBe(true);

    const core = await start(dataDir);
    const client = await Client.connect(core.socketPath);
    expect(await client.call('app.ping')).toEqual({ pong: true });
  });

  it('refuses to start while another core serves the same data folder, without touching its state', async () => {
    const dataDir = newDataDir();
    const first = await start(dataDir);
    const before = readFileSync(join(dataDir, 'state.json'), 'utf8');
    await expect(start(dataDir)).rejects.toThrow(/already running/);
    expect(readFileSync(join(dataDir, 'state.json'), 'utf8')).toBe(before);
    const client = await Client.connect(first.socketPath);
    expect(await client.call('app.ping')).toEqual({ pong: true });
  });

  it('lets requests sent before the core serves wait for it, or answers them "shutting down" if it never does', async () => {
    const api = await ApiServer.listen({ dataDir: newDataDir() });
    const early = await Client.connect(api.socketPath);
    const ping = early.request('app.ping');
    expect(await pendingAfter(ping, 100)).toBe(true);
    api.serve({ model: new Model({ defaultCwd: home }), dispatch: async (method) => ({ method }) });
    expect(await ping).toEqual({ id: 1, result: { method: 'app.ping' } });
    await api.close();

    // A startup that fails closes the server before it serves.
    const failed = await ApiServer.listen({ dataDir: newDataDir() });
    const client = await Client.connect(failed.socketPath);
    const request = client.request('workspace.list');
    expect(await pendingAfter(request, 100)).toBe(true);
    await failed.close();
    expect(await request).toEqual({ id: 1, error: { code: 'internal', message: 'Mindal is shutting down' } });
  });

  it('refuses a path that exists and is not a socket', async () => {
    const dataDir = newDataDir();
    writeFileSync(join(dataDir, 'mindal.sock'), 'not a socket');
    await expect(start(dataDir)).rejects.toThrow(/not a socket/);
  });

  it('uses a short /tmp socket for a long data folder', async () => {
    const dataDir = join(root, 'x'.repeat(100));
    mkdirSync(dataDir);
    const core = await start(dataDir);
    expect(core.socketPath).toMatch(/^\/tmp\/mindal-\d+-[0-9a-f]{12}\.sock$/);
    // The final mode only (see the first test): the chmod sets it whether or not the umask did.
    expect(statSync(core.socketPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dataDir, SOCKET_PATH_FILE), 'utf8').trim()).toBe(core.socketPath);
    const client = await Client.connect(core.socketPath);
    expect(await client.call('app.ping')).toEqual({ pong: true });
  });

  it('gives sessions MINDAL_SOCKET and the shim folder on PATH; the shim runs the CLI with node', async () => {
    const dataDir = newDataDir();
    const core = await start(dataDir);
    const client = await Client.connect(core.socketPath);
    const [shell] = await client.call<Session[]>('session.list');
    await client.call('session.write', { session: shell!.id, text: 'echo "sock=$MINDAL_SOCKET"; echo "path=$PATH"' });
    await client.call('session.press', { session: shell!.id, key: 'enter' });
    await waitForText(client, shell!.id, /^path=/m);
    const text = await readText(client, shell!.id);
    expect(text).toContain(`sock=${core.socketPath}`);
    expect(text).toMatch(new RegExp(`^path=${join(dataDir, 'bin').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}:`, 'm'));
  });
});

describe.runIf(posix)('the run-core shim', () => {
  it('runs the given script with node, with its data folder and the arguments', async () => {
    const { writeCliShim } = await import('../../src/core/cli-shim');
    const dataDir = newDataDir();
    const script = join(root, 'print-args.js');
    writeFileSync(script, 'console.log(JSON.stringify({ args: process.argv.slice(2), dataDir: process.env.MINDAL_DATA_DIR, asNode: process.env.ELECTRON_RUN_AS_NODE ?? null }))');
    const shim = writeCliShim({ binDir: join(dataDir, 'bin'), dataDir, runtime: process.execPath, script });
    const result = spawnSync(shim, ['session', 'write', "it's \"quoted\""], { env: { ...sanitizedEnv(), MINDAL_DATA_DIR: '/elsewhere' }, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ args: ['session', 'write', "it's \"quoted\""], dataDir, asNode: null });
  });
});

describe.runIf(posix)('run-core (bundled) with the API', () => {
  it('serves the API on its socket and writes the shim before the sessions start', async () => {
    const dataDir = newDataDir();
    const env: Record<string, string> = { ...sanitizedEnv(), HOME: home, SHELL: '/bin/bash', MINDAL_DATA_DIR: dataDir, MINDAL_TEST_SHELL: SHELL };
    delete env.ZDOTDIR;
    delete env.BASH_ENV;
    delete env.ENV;
    const child = spawn(process.execPath, [join(repoRoot, 'out', 'core', 'run-core.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    try {
      const line = await new Promise<string>((resolve, reject) => {
        createInterface({ input: child.stdout }).once('line', resolve);
        void exited.then((code) => reject(new Error(`run-core exited with ${code}: ${stderr}`)));
      });
      const ready = JSON.parse(line) as { socket: string };
      expect(ready.socket).toBe(join(dataDir, 'mindal.sock'));
      expect(readFileSync(join(dataDir, SOCKET_PATH_FILE), 'utf8').trim()).toBe(ready.socket);
      const shim = readFileSync(join(dataDir, 'bin', 'mindal'), 'utf8');
      expect(shim).toContain(`exec '${process.execPath}' '${join(repoRoot, 'out', 'cli', 'mindal.js')}' "$@"`);
      expect(shim).not.toContain('ELECTRON_RUN_AS_NODE');
      const client = await Client.connect(ready.socket);
      expect(await client.call('app.ping')).toEqual({ pong: true });
      client.close();
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
      expect(existsSync(ready.socket)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('leaves the shim alone when another core already serves the data folder', async () => {
    const dataDir = newDataDir();
    await start(dataDir);
    mkdirSync(join(dataDir, 'bin'), { recursive: true });
    writeFileSync(join(dataDir, 'bin', 'mindal'), 'the app shim');
    const env: Record<string, string> = { ...sanitizedEnv(), HOME: home, MINDAL_DATA_DIR: dataDir, MINDAL_TEST_SHELL: SHELL };
    const result = spawnSync(process.execPath, [join(repoRoot, 'out', 'core', 'run-core.js')], { env, encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/already running/);
    expect(readFileSync(join(dataDir, 'bin', 'mindal'), 'utf8')).toBe('the app shim');
  });
});
