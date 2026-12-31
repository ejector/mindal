// The bundled `mindal` CLI (out/cli/mindal.js) against the bundled run-core with a temp data
// folder and a clean bash: every command, plain and --json output, exit codes 1–4.
import { spawn } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MindalClient } from '../../src/cli/client';
import type { AppSettings, EventMessage, Session, SettingsState, Workspace } from '../../src/core/protocol';
import { DEFAULT_SETTINGS_TEXT, SETTINGS } from '../../src/core/settings';
import { DEFAULT_TERMINAL_FONT_FAMILY, defaultSettings, showValue } from '../../src/core/settings-table';
import { CLI, runProcess, startRunCore, type ProcessResult, type RunCore } from '../run-core-process';
import { claudeEnv, sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
// Short root: the socket path must stay below the unix limit. realpath: macOS's /private/var.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-cli-')));
// The folders `startRunCore` uses.
const home = join(root, 'home');
const dataDir = join(root, 'data');
const emptyDataDir = join(root, 'empty');
for (const dir of [home, dataDir, emptyDataDir]) mkdirSync(dir);
/** A shim path as `setup claude` gives it on this machine: forward slashes on Windows (Git Bash). */
const hostShim = (path: string): string => (posix ? path : path.replace(/\\/g, '/'));

/** Runs the bundled CLI; `env` is added to a clean environment pointing at the test data folder. */
function cli(args: string[], options: { env?: Record<string, string>; cwd?: string; input?: string } = {}): Promise<ProcessResult> {
  return runProcess(process.execPath, [CLI, ...args], { ...sanitizedEnv(), HOME: home, MINDAL_DATA_DIR: dataDir, ...options.env }, options.cwd ?? root, options.input);
}

/** Runs the CLI with --json, expects exit 0 and returns the parsed output. */
async function json<T>(args: string[], options?: Parameters<typeof cli>[1]): Promise<T> {
  const result = await cli([...args, '--json'], options);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return JSON.parse(result.stdout) as T;
}

/** Runs the CLI and expects exit 0; returns stdout without the trailing newline. */
async function ok(args: string[], options?: Parameters<typeof cli>[1]): Promise<string> {
  const result = await cli(args, options);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout.replace(/\n$/, '');
}

/** The error of a failed --json run, with its exit code. */
async function jsonError(args: string[]): Promise<{ exit: number | null; code: string; message: string }> {
  const result = await cli([...args, '--json']);
  const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string } };
  return { exit: result.code, ...parsed.error };
}

it('is bundled without the viewer’s pages and their libraries', () => {
  expect(readFileSync(CLI, 'utf8')).not.toMatch(/hljs-|highlight\.js|@pierre\/|shiki/i);
});

let core: RunCore | undefined;

beforeAll(async () => {
  if (posix) core = await startRunCore(root);
});

afterAll(async () => {
  await core?.stop();
  rmSync(root, { recursive: true, force: true });
});

async function waitForRead(args: string[], needle: RegExp): Promise<string> {
  let text = '';
  await vi.waitFor(
    async () => {
      text = await ok(['session', 'read', ...args]);
      if (!needle.test(text)) throw new Error(`${String(needle)} not in:\n${text}`);
    },
    { timeout: 10_000, interval: 100 },
  );
  return text;
}

describe.runIf(posix)('mindal CLI against run-core', () => {
  it('creates, lists, renames and closes workspaces', async () => {
    const id = await ok(['workspace', 'new', 'demo-ws', '--cwd', 'sub'], { cwd: home });
    expect(id).toMatch(/^ws_[a-z0-9]+$/);
    const listed = await json<Workspace[]>(['workspace', 'list']);
    expect(listed.find((ws) => ws.id === id)).toMatchObject({ name: 'demo-ws', cwd: join(home, 'sub'), sessions: [] });
    expect(await ok(['workspace', 'list'])).toMatch(new RegExp(`^${id}\\s+demo-ws\\s+0\\s+${join(home, 'sub')}$`, 'm'));
    // The default cwd is the CLI's current folder.
    const here = await json<Workspace>(['workspace', 'new', 'here-ws'], { cwd: home });
    expect(here.cwd).toBe(home);

    expect(await ok(['workspace', 'rename', 'demo-ws', 'renamed-ws'])).toBe('');
    expect((await json<Workspace>(['workspace', 'rename', id, 'renamed2-ws'])).name).toBe('renamed2-ws');
    expect((await json<Workspace>(['workspace', 'close', 'renamed2-ws'])).id).toBe(id);
    expect(await ok(['workspace', 'close', here.id])).toBe('');
    expect((await json<Workspace[]>(['workspace', 'list'])).map((ws) => ws.id)).not.toContain(id);
  });

  it('creates sessions, writes, presses and reads them by name and ID', async () => {
    await ok(['workspace', 'new', 'demo', '--cwd', home]);
    const id = await ok(['session', 'new', '--workspace', 'demo', '--name', 'worker']);
    expect(id).toMatch(/^s_[a-z0-9]+$/);
    const ref = ['worker', '--workspace', 'demo'];
    expect(await ok(['session', 'write', ...ref, 'echo $((6*7))'])).toBe('');
    expect(await json(['session', 'press', ...ref, 'enter'])).toEqual({ ok: true });
    await waitForRead(ref, /^42$/m);
    // A second command's output follows "42", so --lines 1 cannot reach it whether or not bash
    // has drawn its next prompt yet.
    await ok(['session', 'write', id, 'echo $((6*8))']);
    await ok(['session', 'press', id, 'enter']);
    await waitForRead([id], /^48$/m);
    expect(await ok(['session', 'read', id, '--lines', '1'])).not.toContain('42');
    const read = await json<{ text: string }>(['session', 'read', id]);
    expect(read.text).toMatch(/^42$/m);
    // A text after -- may start with dashes; write never presses Enter.
    const dashed = await cli(['session', 'write', id, '--json', '--', '--not-an-option']);
    expect(JSON.parse(dashed.stdout)).toEqual({ ok: true });
    await waitForRead([id], /--not-an-option/);
    await ok(['session', 'press', id, 'ctrl+c']);

    const listed = await json<Session[]>(['session', 'list', '--workspace', 'demo']);
    expect(listed.map((s) => s.name)).toEqual(['worker']);
    expect(await ok(['session', 'list', '--workspace', 'demo'])).toMatch(new RegExp(`^${id}\\s+demo\\s+worker\\s+running\\s+idle`, 'm'));

    expect(await ok(['session', 'rename', ...ref, 'worker-2'])).toBe('');
    expect((await json<Session>(['session', 'close', 'worker-2', '--workspace', 'demo'])).id).toBe(id);
    expect((await cli(['session', 'read', id])).code).toBe(3);
  });

  it('passes the calling session as the owner and locks the new session', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'owners', '--cwd', home]);
    mkdirSync(join(home, 'sub'), { recursive: true });
    const parent = await json<Session>(['session', 'new', '--workspace', ws.id]);
    expect(parent).toMatchObject({ owner: 'user', userInput: 'unlocked', name: 'shell', cwd: home });
    const child = await json<Session>(['session', 'new', '--workspace', 'owners', '--cwd', 'sub'], { env: { MINDAL_SESSION_ID: parent.id }, cwd: home });
    expect(child).toMatchObject({ owner: parent.id, userInput: 'locked', name: 'shell-2', cwd: join(home, 'sub') });
  });

  it('builds a session tree: the calling session as parent, --parent, --top, sibling moves, fold over the API', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'tree-ws', '--cwd', home]);
    const a = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'a']);
    expect(a).toMatchObject({ parent: null, folded: false });
    await ok(['session', 'new', '--workspace', 'tree-ws', '--name', 'b']);
    // Called from inside a: a child, shown after a's block (before b).
    const a1 = await json<Session>(['session', 'new', '--workspace', 'tree-ws', '--name', 'a1'], { env: { MINDAL_SESSION_ID: a.id } });
    expect(a1).toMatchObject({ parent: a.id, owner: a.id });
    // From inside a1, --parent names another parent of the workspace (by name), the owner stays the caller.
    const a2 = await json<Session>(['session', 'new', '--workspace', 'tree-ws', '--name', 'a2', '--parent', 'a'], { env: { MINDAL_SESSION_ID: a1.id } });
    expect(a2).toMatchObject({ parent: a.id, owner: a1.id });
    const a1x = await json<Session>(['session', 'new', '--workspace', 'tree-ws', '--name', 'a1x', '--parent', a1.id]);
    expect(a1x).toMatchObject({ parent: a1.id, owner: 'user' });
    // --top: a top-level session even from inside a session.
    const top = await json<Session>(['session', 'new', '--workspace', 'tree-ws', '--name', 'top', '--top'], { env: { MINDAL_SESSION_ID: a.id } });
    expect(top).toMatchObject({ parent: null, owner: a.id });
    // A caller in another workspace gives a top-level session.
    const elsewhere = await json<Workspace>(['workspace', 'new', 'tree-other', '--cwd', home]);
    const foreign = await json<Session>(['session', 'new', '--workspace', elsewhere.id], { env: { MINDAL_SESSION_ID: a.id } });
    expect(foreign).toMatchObject({ parent: null, owner: a.id });

    const listed = async () =>
      (await json<Array<Session & { position: number }>>(['session', 'list', '--workspace', 'tree-ws'])).map((s) => `${s.name}:${s.position}:${s.parent === null ? '-' : s.parent === a.id ? 'a' : 'a1'}`);
    expect(await listed()).toEqual(['a:1:-', 'a1:2:a', 'a1x:3:a1', 'a2:4:a', 'b:5:-', 'top:6:-']);
    // The text list is unchanged.
    expect(await ok(['session', 'list', '--workspace', 'tree-ws'])).toMatch(/^ID\s+WORKSPACE\s+NAME/m);

    // --to counts among the siblings; the session moves with its descendants.
    expect(await json<{ position: number }>(['session', 'move', a1.id, '--to', 'last'])).toMatchObject({ position: 3 });
    expect(await listed()).toEqual(['a:1:-', 'a2:2:a', 'a1:3:a', 'a1x:4:a1', 'b:5:-', 'top:6:-']);
    await ok(['session', 'move', 'a', '--workspace', 'tree-ws', '--after', 'b']);
    expect(await listed()).toEqual(['b:1:-', 'a:2:-', 'a2:3:a', 'a1:4:a', 'a1x:5:a1', 'top:6:-']);
    // Not a sibling, or past the siblings: exit 2.
    expect(await jsonError(['session', 'move', a1.id, '--before', 'b', '--workspace', 'tree-ws'])).toMatchObject({ exit: 2, message: expect.stringContaining('not a sibling') });
    expect((await jsonError(['session', 'move', a1.id, '--to', '3'])).exit).toBe(2);

    // --parent with --top: exit 2; an unknown parent or one of another workspace: exit 3.
    expect((await jsonError(['session', 'new', '--workspace', 'tree-ws', '--parent', 'a', '--top'])).exit).toBe(2);
    expect((await jsonError(['session', 'new', '--workspace', 'tree-ws', '--parent', 'none'])).exit).toBe(3);
    expect((await jsonError(['session', 'new', '--workspace', 'tree-ws', '--parent', foreign.id])).exit).toBe(3);

    // Fold (the window's arrow) goes through the same API; closing a parent keeps its children.
    const client = await MindalClient.connect(core!.socket);
    try {
      expect(await client.call('session.fold', { session: a.id, folded: true })).toMatchObject({ folded: true });
    } finally {
      client.close();
    }
    expect((await json<Session>(['session', 'close', a.id])).id).toBe(a.id);
    expect(await listed()).toEqual(['b:1:-', 'a2:2:-', 'a1:3:-', 'a1x:4:a1', 'top:5:-']);
    await ok(['workspace', 'close', ws.id]);
    await ok(['workspace', 'close', elsewhere.id]);
  });

  it('closes a session with its helpers with --with-helpers; without it the helpers move up', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'helpers-ws', '--cwd', home]);
    const make = (name: string, parent?: string): Promise<Session> =>
      json<Session>(['session', 'new', '--workspace', ws.id, '--name', name], parent ? { env: { MINDAL_SESSION_ID: parent } } : undefined);
    const listed = async () => {
      const sessions = await json<Session[]>(['session', 'list', '--workspace', ws.id]);
      const names = new Map(sessions.map((s) => [s.id, s.name]));
      return sessions.map((s) => `${s.name}:${s.parent === null ? '-' : names.get(s.parent)}`);
    };
    const p = await make('p');
    const c = await make('c', p.id);
    await make('g', c.id);
    await make('x');
    expect(await listed()).toEqual(['p:-', 'c:p', 'g:c', 'x:-']);
    // Without the option the children move up a level, in place.
    expect(await ok(['session', 'close', p.id])).toBe('');
    expect(await listed()).toEqual(['c:-', 'g:c', 'x:-']);
    // With it the session and all its helpers close, printing nothing.
    const q = await make('q');
    const d = await make('d', q.id);
    await make('h', d.id);
    expect(await listed()).toEqual(['c:-', 'g:c', 'x:-', 'q:-', 'd:q', 'h:d']);
    expect(await ok(['session', 'close', 'q', '--workspace', 'helpers-ws', '--with-helpers'])).toBe('');
    expect(await listed()).toEqual(['c:-', 'g:c', 'x:-']);
    expect((await jsonError(['session', 'read', d.id])).exit).toBe(3);
    // On a session without helpers it closes that session alone.
    expect(await ok(['session', 'close', 'x', '--workspace', 'helpers-ws', '--with-helpers'])).toBe('');
    expect(await listed()).toEqual(['c:-', 'g:c']);
    expect(await json<Session>(['session', 'close', c.id, '--with-helpers'])).toMatchObject({ id: c.id });
    expect(await listed()).toEqual([]);
    // The help lists the option.
    expect(await ok(['session', 'close', '--help'])).toMatch(/--with-helpers\s+close its helpers/);
    await ok(['workspace', 'close', ws.id]);
  });

  it('opens sessions in a split with --split-of and takes them out with session unsplit', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'split-ws', '--cwd', home]);
    const a = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'a']);
    expect(a).toMatchObject({ split: null, splitPlace: null });
    await ok(['session', 'new', '--workspace', ws.id, '--name', 'z']);
    const order = async () => (await json<Session[]>(['session', 'list', '--workspace', 'split-ws'])).map((s) => s.name);
    // From inside a, by ID: placed as the window's split of a (top-level, right after a's block),
    // owned by the user and unlocked, not by a; in a new split [a, b].
    const b = await json<Session>(['session', 'new', '--workspace', 'split-ws', '--name', 'b', '--split-of', a.id], { env: { MINDAL_SESSION_ID: a.id } });
    expect(b.split).toMatch(/^sp_[a-z0-9]+$/);
    expect(b).toMatchObject({ parent: null, owner: 'user', userInput: 'unlocked', splitPlace: 2 });
    expect(await order()).toEqual(['a', 'b', 'z']);
    // By name in --workspace, with --exec, --cwd and --top: a top-level session at the end, owned
    // by the caller; right after a in the split, before b.
    mkdirSync(join(home, 'split-sub'), { recursive: true });
    const c = await json<Session>(
      ['session', 'new', '--workspace', 'split-ws', '--name', 'c', '--split-of', 'a', '--exec', 'sleep 60', '--cwd', 'split-sub', '--top'],
      { cwd: home, env: { MINDAL_SESSION_ID: a.id } },
    );
    expect(c).toMatchObject({ parent: null, owner: a.id, userInput: 'locked', split: b.split, splitPlace: 2, cwd: join(home, 'split-sub') });
    expect(await order()).toEqual(['a', 'b', 'z', 'c']);
    // --parent works with it too, owned by the caller; the plain output is the ID.
    const d = await ok(['session', 'new', '--workspace', 'split-ws', '--name', 'd', '--split-of', 'b', '--parent', 'c'], { env: { MINDAL_SESSION_ID: a.id } });
    expect(d).toMatch(/^s_[a-z0-9]+$/);
    expect((await json<Session[]>(['session', 'list', '--workspace', 'split-ws'])).find((s) => s.id === d)).toMatchObject({
      parent: c.id,
      owner: a.id,
      userInput: 'locked',
    });
    expect(await order()).toEqual(['a', 'b', 'z', 'c', 'd']);

    const panes = async () =>
      (await json<Session[]>(['session', 'list', '--workspace', 'split-ws']))
        .filter((s) => s.split !== null)
        .sort((x, y) => x.splitPlace! - y.splitPlace!)
        .map((s) => s.name);
    expect(await panes()).toEqual(['a', 'c', 'b', 'd']);
    const all = await json<Session[]>(['session', 'list', '--workspace', 'split-ws']);
    expect(new Set(all.map((s) => s.split))).toEqual(new Set([b.split, null])); // z is in none
    expect((await json<Workspace[]>(['workspace', 'list'])).find((w) => w.id === ws.id)?.splits).toEqual([
      { id: b.split, sessions: [a.id, c.id, b.id, d], sizes: [0.25, 0.25, 0.25, 0.25] },
    ]);
    // The text list is unchanged.
    expect(await ok(['session', 'list', '--workspace', 'split-ws'])).toMatch(/^ID\s+WORKSPACE\s+NAME\s+STATE\s+STATUS\s+TITLE$/m);

    // unsplit by name and by ID; a session in no split stays as it is.
    expect(await ok(['session', 'unsplit', 'c', '--workspace', 'split-ws'])).toBe('');
    expect(await panes()).toEqual(['a', 'b', 'd']);
    expect(await json<Session>(['session', 'unsplit', c.id])).toMatchObject({ id: c.id, split: null, splitPlace: null });
    expect(await json<Session>(['session', 'unsplit', b.id])).toMatchObject({ split: null, splitPlace: null });
    expect(await panes()).toEqual(['a', 'd']);
    // A split left with one session ends.
    await ok(['session', 'unsplit', d]);
    expect(await panes()).toEqual([]);
    expect((await json<Workspace[]>(['workspace', 'list'])).find((w) => w.id === ws.id)?.splits).toEqual([]);

    // Errors: an empty --split-of exits 2 before connecting, an unknown session 3, an ID of
    // another workspace 2, unsplit without a session 2 and of an unknown one 3.
    expect((await jsonError(['session', 'new', '--workspace', 'split-ws', '--split-of', ''])).exit).toBe(2);
    expect(await jsonError(['session', 'new', '--workspace', 'split-ws', '--split-of', 'none'])).toMatchObject({ exit: 3, code: 'not_found' });
    const other = await json<Workspace>(['workspace', 'new', 'split-other', '--cwd', home]);
    const foreign = await json<Session>(['session', 'new', '--workspace', other.id]);
    expect(await jsonError(['session', 'new', '--workspace', 'split-ws', '--split-of', foreign.id])).toEqual({
      exit: 2,
      code: 'invalid_params',
      message: `--split-of names a session of another workspace: ${foreign.id}`,
    });
    const plain = await cli(['session', 'new', '--workspace', 'split-ws', '--split-of', foreign.id]);
    expect(plain).toMatchObject({ code: 2, stdout: '' });
    expect(plain.stderr).toContain('--split-of names a session of another workspace');
    expect((await jsonError(['session', 'unsplit'])).exit).toBe(2);
    expect((await jsonError(['session', 'unsplit', 's_zzzz'])).exit).toBe(3);
    // Nothing was created by the failed calls.
    expect((await json<Session[]>(['session', 'list', '--workspace', 'split-ws'])).map((s) => s.name).sort()).toEqual(['a', 'b', 'c', 'd', 'z']);
    await ok(['workspace', 'close', ws.id]);
    await ok(['workspace', 'close', other.id]);
  });

  it('joins open sessions into a split with session join', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'join-ws', '--cwd', home]);
    const make = (name: string, extra: string[] = []) => json<Session>(['session', 'new', '--workspace', ws.id, '--name', name, ...extra]);
    const a = await make('a');
    const b = await make('b');
    const c = await make('c');
    const d = await make('d');
    const e = await make('e', ['--parent', 'a']);
    const listed = () => json<Session[]>(['session', 'list', '--workspace', 'join-ws']);
    const splits = async () => (await json<Workspace[]>(['workspace', 'list'])).find((w) => w.id === ws.id)!.splits;
    const order = async () => (await listed()).map((s) => s.name);
    const rowsBefore = await listed();

    // Two lone sessions make a new split [a, b] with equal widths; the plain output is empty.
    expect(await ok(['session', 'join', b.id, '--split-of', a.id])).toBe('');
    const first = await splits();
    expect(first).toEqual([{ id: expect.stringMatching(/^sp_[a-z0-9]+$/), sessions: [a.id, b.id], sizes: [0.5, 0.5] }]);
    const sp = first[0]!.id;
    expect((await listed()).filter((s) => s.split !== null).map((s) => [s.name, s.split, s.splitPlace])).toEqual([
      ['a', sp, 1],
      ['b', sp, 2],
    ]);

    // By name with --workspace, into a split: right after the target, widths equal; --json prints
    // the joined session with its split fields.
    expect(await json<Session>(['session', 'join', 'c', '--split-of', 'a', '--workspace', 'join-ws'])).toMatchObject({
      id: c.id,
      split: sp,
      splitPlace: 2,
    });
    expect(await splits()).toEqual([{ id: sp, sessions: [a.id, c.id, b.id], sizes: [1 / 3, 1 / 3, 1 / 3] }]);

    // A session in another split leaves it; a split left with one session ends. A --split-of name
    // is looked up in the session's own workspace when the session is an ID.
    await ok(['session', 'join', e.id, '--split-of', d.id]);
    const de = (await splits()).find((x) => x.id !== sp)!;
    expect(de.sessions).toEqual([d.id, e.id]);
    expect(await json<Session>(['session', 'join', d.id, '--split-of', 'b'])).toMatchObject({ split: sp, splitPlace: 4 });
    expect(await splits()).toEqual([{ id: sp, sessions: [a.id, c.id, b.id, d.id], sizes: [0.25, 0.25, 0.25, 0.25] }]);
    expect((await listed()).find((s) => s.id === e.id)).toMatchObject({ split: null, splitPlace: null });

    // Already in the target's split: nothing changes, no error.
    expect(await json<Session>(['session', 'join', b.id, '--split-of', a.id])).toMatchObject({ id: b.id, split: sp, splitPlace: 3 });
    expect(await splits()).toEqual([{ id: sp, sessions: [a.id, c.id, b.id, d.id], sizes: [0.25, 0.25, 0.25, 0.25] }]);

    // Only splits changed: the rows, parents, owners and locks are as they were.
    const pick = (list: Session[]) => list.map((s) => ({ id: s.id, parent: s.parent, owner: s.owner, userInput: s.userInput }));
    expect(pick(await listed())).toEqual(pick(rowsBefore));
    expect(await order()).toEqual(['a', 'e', 'b', 'c', 'd']);

    // Errors: --split-of missing or empty exits 2, the same session 2, a session of another
    // workspace 2 (in the option's wording), an unknown target or session 3; nothing changes.
    expect(await jsonError(['session', 'join', b.id])).toMatchObject({ exit: 2, message: 'Missing option --split-of <s>' });
    expect(await jsonError(['session', 'join', b.id, '--split-of', ''])).toMatchObject({ exit: 2, message: '--split-of needs a session' });
    expect(await jsonError(['session', 'join', b.id, '--split-of', ' '])).toMatchObject({ exit: 2, message: '--split-of needs a session' });
    expect(await jsonError(['session', 'join', a.id, '--split-of', a.id])).toEqual({
      exit: 2,
      code: 'invalid_params',
      message: 'A session cannot join its own split',
    });
    const other = await json<Workspace>(['workspace', 'new', 'join-other', '--cwd', home]);
    const foreign = await json<Session>(['session', 'new', '--workspace', other.id]);
    expect(await jsonError(['session', 'join', e.id, '--split-of', foreign.id])).toEqual({
      exit: 2,
      code: 'invalid_params',
      message: `--split-of names a session of another workspace: ${foreign.id}`,
    });
    const plain = await cli(['session', 'join', foreign.id, '--split-of', a.id]);
    expect(plain).toMatchObject({ code: 2, stdout: '' });
    expect(plain.stderr).toContain(`--split-of names a session of another workspace: ${a.id}`);
    expect(await jsonError(['session', 'join', e.id, '--split-of', 'none'])).toMatchObject({ exit: 3, code: 'not_found' });
    expect(await jsonError(['session', 'join', 'none', '--split-of', 'a', '--workspace', 'join-ws'])).toMatchObject({ exit: 3, code: 'not_found' });
    expect(await splits()).toEqual([{ id: sp, sessions: [a.id, c.id, b.id, d.id], sizes: [0.25, 0.25, 0.25, 0.25] }]);
    expect((await json<Workspace[]>(['workspace', 'list'])).find((w) => w.id === other.id)!.splits).toEqual([]);

    // The help says what it does.
    expect(await ok(['session', 'join', '--help'])).toMatch(/--split-of <s>\s+join the split of this session, right after it/);
    await ok(['workspace', 'close', ws.id]);
    await ok(['workspace', 'close', other.id]);
  });

  it("places a --split-of session of a child under the child's parent, owned by that parent", async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'split-child-ws', '--cwd', home]);
    const lead = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'lead']);
    const w = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'w'], { env: { MINDAL_SESSION_ID: lead.id } });
    expect(w).toMatchObject({ parent: lead.id, owner: lead.id });
    await ok(['session', 'new', '--workspace', ws.id, '--name', 'wx'], { env: { MINDAL_SESSION_ID: w.id } });
    await ok(['session', 'new', '--workspace', ws.id, '--name', 'w2'], { env: { MINDAL_SESSION_ID: lead.id } });
    // From inside w: lead's child right after w's block (w, wx), owned by lead and locked.
    const n = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'n', '--split-of', 'w'], { env: { MINDAL_SESSION_ID: w.id } });
    expect(n).toMatchObject({ parent: lead.id, owner: lead.id, userInput: 'locked', splitPlace: 2 });
    expect((await json<Session[]>(['session', 'list', '--workspace', ws.id])).map((s) => s.name)).toEqual(['lead', 'w', 'wx', 'n', 'w2']);
    // Outside any session: the same place and owner.
    const m = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'm', '--split-of', w.id]);
    expect(m).toMatchObject({ parent: lead.id, owner: lead.id, userInput: 'locked', splitPlace: 2 });
    expect((await json<Session[]>(['session', 'list', '--workspace', ws.id])).map((s) => s.name)).toEqual(['lead', 'w', 'wx', 'm', 'n', 'w2']);
    expect((await json<Workspace[]>(['workspace', 'list'])).find((x) => x.id === ws.id)?.splits[0]?.sessions).toEqual([w.id, m.id, n.id]);
    await ok(['workspace', 'close', ws.id]);
  });

  it('fails session select without a window (exit 1), an unknown session with 3', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'select-ws', '--cwd', home]);
    const session = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'pick']);
    expect(await jsonError(['session', 'select', session.id])).toEqual({ exit: 1, code: 'no_window', message: 'Mindal has no window' });
    const plain = await cli(['session', 'select', 'pick', '--workspace', 'select-ws']);
    expect(plain).toMatchObject({ code: 1, stdout: '' });
    expect(plain.stderr).toContain('Mindal has no window');
    expect((await jsonError(['session', 'select', 'none', '--workspace', 'select-ws'])).exit).toBe(3);
    expect((await cli(['session', 'select'])).code).toBe(2);
    await ok(['workspace', 'close', ws.id]);
  });

  it('waits for an exec session to exit and prints its code', async () => {
    await ok(['workspace', 'new', 'exec-ws', '--cwd', home]);
    const id = await ok(['session', 'new', '--workspace', 'exec-ws', '--exec', "sh -c 'sleep 0.3; exit 3'"]);
    const waited = await cli(['session', 'wait', id, '--exit', '--timeout', '10']);
    expect(waited).toMatchObject({ code: 0, stdout: '3\n' });
    expect(await json(['session', 'wait', id, '--exit'])).toEqual({ exitCode: 3 });
    const missing = await ok(['session', 'new', '--workspace', 'exec-ws', '--exec', 'no-such-program-mindal']);
    expect(await ok(['session', 'wait', missing, '--exit'])).toBe('127');
    // A write into an exited session fails with 1.
    expect(await jsonError(['session', 'write', missing, 'x'])).toMatchObject({ exit: 1, code: 'exited' });
  });

  it('runs the shell of --shell, keeps it in --json and gives it to a --split-of session', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'shell-ws', '--cwd', home]);
    try {
      // A session without --shell follows the setting: shell null.
      const plain = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'plain']);
      expect(plain.shell).toBeNull();
      // /bin/sh has no integration: write delivers after the quiet period.
      const own = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'own', '--shell', ' /bin/sh ']);
      expect(own.shell).toBe('/bin/sh');
      await ok(['session', 'write', own.id, 'echo "zero=$0"']);
      await ok(['session', 'press', own.id, 'enter']);
      await waitForRead([own.id], /^zero=\/bin\/sh$/m);
      const listed = await json<Session[]>(['session', 'list', '--workspace', ws.id]);
      expect(Object.fromEntries(listed.map((s) => [s.name, s.shell]))).toEqual({ plain: null, own: '/bin/sh' });

      // A --split-of session without --shell runs the shell of the session it splits, as its own.
      const split = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'split', '--split-of', own.id]);
      expect(split).toMatchObject({ shell: '/bin/sh', split: expect.stringMatching(/^sp_/) });
      await ok(['session', 'write', split.id, 'echo "zero=$0"']);
      await ok(['session', 'press', split.id, 'enter']);
      await waitForRead([split.id], /^zero=\/bin\/sh$/m);
      // A split of a following session follows the setting too; --shell wins over the split's shell.
      expect((await json<Session>(['session', 'new', '--workspace', ws.id, '--split-of', plain.id])).shell).toBeNull();
      const bash = await json<Session>(['session', 'new', '--workspace', ws.id, '--split-of', own.id, '--shell', '/bin/bash --noprofile --norc']);
      expect(bash.shell).toBe('/bin/bash --noprofile --norc');
      await ok(['session', 'write', bash.id, 'echo "zero=$0 $BASH_VERSION"']);
      await ok(['session', 'press', bash.id, 'enter']);
      await waitForRead([bash.id], /^zero=\/bin\/bash \d/m);

      // A shell that cannot be found fails (exit 2) and makes no session; --shell with --exec is a
      // usage error before connecting.
      const before = (await json<Session[]>(['session', 'list', '--workspace', ws.id])).length;
      expect(await jsonError(['session', 'new', '--workspace', ws.id, '--shell', join(root, 'missing-shell')])).toEqual({
        exit: 2,
        code: 'invalid_params',
        message: `Shell not found: ${join(root, 'missing-shell')}`,
      });
      const missing = await cli(['session', 'new', '--workspace', ws.id, '--shell', 'no-such-shell-mindal']);
      expect(missing).toMatchObject({ code: 2, stdout: '' });
      expect(missing.stderr).toContain('Shell not found: no-such-shell-mindal');
      expect(await jsonError(['session', 'new', '--workspace', ws.id, '--shell', '/bin/sh', '--exec', 'true'])).toMatchObject({
        exit: 2,
        code: 'invalid_params',
        message: 'Give either --exec or --shell, not both',
      });
      expect((await json<Session[]>(['session', 'list', '--workspace', ws.id])).length).toBe(before);
    } finally {
      await ok(['workspace', 'close', ws.id]);
    }
  });

  it('sets statuses and waits for them', async () => {
    await ok(['workspace', 'new', 'status-ws', '--cwd', home]);
    const id = await ok(['session', 'new', '--workspace', 'status-ws', '--name', 'agent']);
    let finished = false;
    const waiting = cli(['session', 'wait', 'agent', '--workspace', 'status-ws', '--status', 'done,blocked', '--timeout', '20']).finally(() => (finished = true));
    // A status that is not waited for does not end the wait.
    expect(await ok(['status', 'set', id, 'working'])).toBe('');
    await vi.waitFor(async () => expect(await ok(['session', 'list', '--workspace', 'status-ws'])).toMatch(/\bworking\b/));
    expect(finished).toBe(false);
    const set = await json<Session>(['status', 'set', 'agent', '--workspace', 'status-ws', 'blocked', '--msg', 'needs approval']);
    expect(set.status).toMatchObject({ state: 'blocked', msg: 'needs approval' });
    expect(await waiting).toMatchObject({ code: 0, stdout: 'blocked\n' });
    // Already reported: returns at once.
    expect(await json(['session', 'wait', id, '--status', 'blocked'])).toEqual({ status: 'blocked' });
    // A timeout exits 1.
    const timedOut = await cli(['session', 'wait', id, '--status', 'done', '--timeout', '0.3']);
    expect(timedOut.code).toBe(1);
    expect(timedOut.stderr).toMatch(/^mindal: Timed out/);
    expect(await jsonError(['session', 'wait', id, '--status', 'done', '--timeout', '0.2'])).toMatchObject({ exit: 1, code: 'timeout' });
    expect(await jsonError(['status', 'set', id, 'finished'])).toMatchObject({ exit: 2, code: 'invalid_params' });
    expect(await ok(['session', 'list', '--workspace', 'status-ws'])).toMatch(/blocked: needs approval/);
  });

  it("sets, shows and clears a session's bar", async () => {
    await ok(['workspace', 'new', 'bar-ws', '--cwd', home]);
    const id = await ok(['session', 'new', '--workspace', 'bar-ws', '--name', 'barred']);
    expect(await ok(['bar', 'show', id])).toBe('(empty)');
    expect(await json(['bar', 'show', id])).toEqual([]);

    const to = Math.floor(Date.now() / 1000) + 2 * 3600 + 15 * 60 + 30;
    const items = [
      { type: 'text', text: 'Max 5x ', color: 'blue', title: 'plan', extra: true },
      { type: 'separator' },
      { type: 'text', text: ' 5h ' },
      { type: 'meter', value: 0.5, color: 'yellow' },
      { type: 'text', text: ' ' },
      { type: 'countdown', to },
    ];
    expect(await ok(['bar', 'set', id, '--items', JSON.stringify(items)])).toBe('');
    expect(await ok(['bar', 'show', 'barred', '--workspace', 'bar-ws'])).toMatch(/^Max 5x │ 5h ▰▰▰▱▱▱ 2h 1[45]m$/);
    const shown = await json<unknown[]>(['bar', 'show', id]);
    // Normalized: the unknown key is dropped.
    expect(shown[0]).toEqual({ type: 'text', text: 'Max 5x ', color: 'blue', title: 'plan' });
    expect(shown).toHaveLength(6);

    // --json prints the session.
    const set = await json<Session>(['bar', 'set', 'barred', '--workspace', 'bar-ws', '--items', '[{"type": "text", "text": "API"}]']);
    expect(set).toMatchObject({ id, bar: [{ type: 'text', text: 'API' }] });
    expect(await ok(['bar', 'show', id])).toBe('API');

    // Invalid items: exit 2 naming the item, and the bar stays as it was.
    const bad = await cli(['bar', 'set', id, '--items', '[{"type": "text", "text": "ok"}, {"type": "bogus"}]']);
    expect(bad).toMatchObject({ code: 2, stdout: '' });
    expect(bad.stderr).toMatch(/^mindal: items\[1\]: type must be one of/);
    expect(await jsonError(['bar', 'set', id, '--items', '[{"type": "meter"}]'])).toMatchObject({ exit: 2, code: 'invalid_params', message: 'items[0]: value must be a number' });
    expect(await jsonError(['bar', 'set', id, '--items', 'nope'])).toMatchObject({ exit: 2, code: 'invalid_params' });
    expect(await ok(['bar', 'show', id])).toBe('API');

    // A graphic meter: `bar show` prints it as ▰▱, --json keeps its style; an unknown style is
    // dropped (the meter is text).
    const graphic = [
      { type: 'meter', value: 0.42, width: 10, style: 'graphic', color: 'yellow' },
      { type: 'text', text: ' ' },
      { type: 'meter', value: 0.5, width: 4, style: 'text' },
    ];
    expect(await ok(['bar', 'set', id, '--items', JSON.stringify(graphic)])).toBe('');
    expect(await ok(['bar', 'show', id])).toBe('▰▰▰▰▱▱▱▱▱▱ ▰▰▱▱');
    expect(await json<unknown[]>(['bar', 'show', id])).toEqual(graphic);
    expect(await ok(['bar', 'set', id, '--items', '[{"type": "text", "text": "ok "}, {"type": "meter", "value": 0.5, "width": 4, "style": "round"}]'])).toBe('');
    expect(await ok(['bar', 'show', id])).toBe('ok ▰▰▱▱');
    expect(await json<unknown[]>(['bar', 'show', id])).toEqual([{ type: 'text', text: 'ok ' }, { type: 'meter', value: 0.5, width: 4 }]);

    // Nothing shown now (every item past its until): (empty), and --json still has the items.
    await ok(['bar', 'set', id, '--items', '[{"type": "meter", "value": 0.5, "until": 1}, {"type": "separator"}]']);
    expect(await ok(['bar', 'show', id])).toBe('(empty)');
    expect(await json<unknown[]>(['bar', 'show', id])).toHaveLength(2);
    expect(await jsonError(['bar', 'set', id, '--items', '[{"type": "time", "at": 1e13}]'])).toMatchObject({ exit: 2, code: 'invalid_params', message: 'items[0]: at must be a Unix time in seconds' });

    // A spacer: two spaces between items in `bar show`; a bar of spacers alone is not shown.
    const spaced = [{ type: 'text', text: 'build' }, { type: 'spacer', color: 'red' }, { type: 'text', text: 'ok' }];
    expect(await ok(['bar', 'set', id, '--items', JSON.stringify(spaced)])).toBe('');
    expect(await ok(['bar', 'show', id])).toBe('build  ok');
    expect((await json<unknown[]>(['bar', 'show', id]))[1]).toEqual({ type: 'spacer' });
    await ok(['bar', 'set', id, '--items', '[{"type": "spacer"}, {"type": "separator"}, {"type": "spacer"}]']);
    expect(await ok(['bar', 'show', id])).toBe('(empty)');

    expect(await ok(['bar', 'clear', id])).toBe('');
    expect(await ok(['bar', 'show', id])).toBe('(empty)');
    await ok(['bar', 'set', id, '--items', '[{"type": "separator"}]']);
    expect(await json<Session>(['bar', 'clear', 'barred', '--workspace', 'bar-ws'])).toMatchObject({ id, bar: [] });

    expect(await jsonError(['bar', 'show', 's_zzzz'])).toMatchObject({ exit: 3, code: 'not_found' });
    expect(await jsonError(['bar', 'clear', 'ghost', '--workspace', 'bar-ws'])).toMatchObject({ exit: 3, code: 'not_found' });
  });

  it('moves workspaces and sessions, with positions in the lists and clear errors', async () => {
    const names = async () => (await json<Workspace[]>(['workspace', 'list'])).filter((w) => w.name.startsWith('mv-')).map((w) => w.name);
    const a = await json<Workspace>(['workspace', 'new', 'mv-a', '--cwd', home]);
    await ok(['workspace', 'new', 'mv-b', '--cwd', home]);
    await ok(['workspace', 'new', 'mv-c', '--cwd', home]);
    expect(await ok(['workspace', 'move', 'mv-a', '--to', 'last'])).toBe('');
    expect(await names()).toEqual(['mv-b', 'mv-c', 'mv-a']);
    const moved = await json<Workspace & { position: number }>(['workspace', 'move', 'mv-a', '--before', 'mv-b']);
    expect(moved).toMatchObject({ id: a.id });
    const listedWs = await json<Array<Workspace & { position: number }>>(['workspace', 'list']);
    expect(moved.position).toBe(listedWs.findIndex((w) => w.name === 'mv-a') + 1);
    expect(await names()).toEqual(['mv-a', 'mv-b', 'mv-c']);
    await ok(['workspace', 'move', 'mv-a', '--after', 'mv-b']);
    expect(await names()).toEqual(['mv-b', 'mv-a', 'mv-c']);
    await ok(['workspace', 'move', 'mv-b', '--to', 'last']);
    expect(await names()).toEqual(['mv-a', 'mv-c', 'mv-b']);
    // A move to the same place still prints the object and its position.
    const same = await json<{ position: number }>(['workspace', 'move', 'mv-a', '--before', 'mv-c']);
    expect(await names()).toEqual(['mv-a', 'mv-c', 'mv-b']);
    const all = await json<Array<Workspace & { position: number }>>(['workspace', 'list']);
    expect(same.position).toBe(all.findIndex((w) => w.name === 'mv-a') + 1);
    expect(all.map((w) => w.position)).toEqual(all.map((_, i) => i + 1));
    // The text list is unchanged: no position column.
    expect(await ok(['workspace', 'list'])).toMatch(/^ID\s+NAME\s+SESSIONS\s+CWD$/m);

    const s1 = await ok(['session', 'new', '--workspace', 'mv-a', '--name', 'one']);
    const s2 = await ok(['session', 'new', '--workspace', 'mv-a', '--name', 'two']);
    await ok(['session', 'new', '--workspace', 'mv-a', '--name', 'three']);
    const order = async () => (await json<Session[]>(['session', 'list', '--workspace', 'mv-a'])).map((s) => s.name);
    expect(await ok(['session', 'move', s1, '--to', 'last'])).toBe('');
    expect(await order()).toEqual(['two', 'three', 'one']);
    expect(await json<Session & { position: number }>(['session', 'move', 'three', '--workspace', 'mv-a', '--before', s2])).toMatchObject({ name: 'three', position: 1 });
    expect(await order()).toEqual(['three', 'two', 'one']);
    await ok(['session', 'move', s2, '--after', 'one', '--workspace', 'mv-a']);
    expect(await order()).toEqual(['three', 'one', 'two']);
    const listed = await json<Array<Session & { position: number }>>(['session', 'list', '--workspace', 'mv-a']);
    expect(listed.map((s) => s.position)).toEqual([1, 2, 3]);

    // Errors: unknown names 3, bad positions and other workspaces' sessions 2.
    expect((await jsonError(['workspace', 'move', 'mv-none', '--to', '1'])).exit).toBe(3);
    expect((await jsonError(['workspace', 'move', 'mv-a', '--before', 'mv-none'])).exit).toBe(3);
    expect(await jsonError(['workspace', 'move', 'mv-a', '--to', '99'])).toMatchObject({ exit: 2, code: 'invalid_params', message: expect.stringContaining('out of range') });
    expect((await jsonError(['workspace', 'move', 'mv-a', '--before', 'mv-a'])).exit).toBe(2);
    expect((await jsonError(['workspace', 'move', 'mv-a'])).exit).toBe(2);
    expect((await jsonError(['workspace', 'move', 'mv-a', '--to', '0'])).exit).toBe(2);
    expect((await jsonError(['session', 'move', 'nope', '--workspace', 'mv-a', '--to', '1'])).exit).toBe(3);
    const other = await ok(['session', 'new', '--workspace', 'mv-b']);
    expect((await jsonError(['session', 'move', s1, '--after', other])).exit).toBe(2);
    await ok(['workspace', 'close', 'mv-a']);
    await ok(['workspace', 'close', 'mv-b']);
    await ok(['workspace', 'close', 'mv-c']);
  });

  it('moves a session with a running program to another workspace', async () => {
    const from = await json<Workspace>(['workspace', 'new', 'tw-old', '--cwd', home]);
    const to = await json<Workspace>(['workspace', 'new', 'tw-new', '--cwd', home]);
    const loop = `sh -c 'echo "PID $$"; while read -r line; do echo "got $line in $$"; done'`;
    const s = await ok(['session', 'new', '--workspace', 'tw-old', '--name', 'worker', '--exec', loop]);
    const child = await ok(['session', 'new', '--workspace', 'tw-old', '--name', 'child', '--parent', s]);
    const x = await ok(['session', 'new', '--workspace', 'tw-new', '--name', 'worker']);
    const x1 = await ok(['session', 'new', '--workspace', 'tw-new', '--name', 'x1', '--parent', x]);
    const pid = /PID (\d+)/.exec(await waitForRead([s], /PID \d+/))![1]!;

    const env = { ...sanitizedEnv(), HOME: home, MINDAL_DATA_DIR: dataDir };
    const watch = spawn(process.execPath, [CLI, 'events', '--workspace', 'tw-old'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const lines: string[] = [];
    createInterface({ input: watch.stdout }).on('line', (line) => lines.push(line));
    try {
      // The subscription is made once the CLI has connected: rename until an event shows.
      let n = 0;
      await vi.waitFor(
        async () => {
          await ok(['session', 'rename', child, `child-${++n}`]);
          if (lines.length === 0) throw new Error('no event yet');
        },
        { timeout: 10_000, interval: 200 },
      );
      const waiting = cli(['session', 'wait', s, '--status', 'done', '--timeout', '30']);

      // Wrong uses change nothing.
      const move = ['session', 'move', 'worker', '--workspace', 'tw-old', '--to-workspace'];
      expect(await jsonError([...move, 'tw-none'])).toMatchObject({ exit: 3, code: 'not_found' });
      expect(await jsonError([...move, 'tw-new', '--after', x1])).toMatchObject({ exit: 2, message: `Session x1 (${x1}) is not a top-level session of workspace tw-new` });
      expect(await jsonError([...move, 'tw-new', '--before', child])).toMatchObject({ exit: 2, code: 'invalid_params' });
      expect(await jsonError([...move, 'tw-new', '--before', 'nope'])).toMatchObject({ exit: 3, code: 'not_found' });
      expect(await jsonError([...move, 'tw-new', '--to', '1', '--before', x])).toMatchObject({ exit: 2, message: expect.stringContaining('at most one of --to') });
      expect(await jsonError(['session', 'move', s])).toMatchObject({ exit: 2, message: expect.stringContaining('--to-workspace') });
      expect((await json<Session>(['session', 'list', '--workspace', 'tw-old']))).toHaveLength(2);

      // It prints nothing; a taken name gets -2.
      expect(await ok([...move, 'tw-new'])).toBe('');
      const listed = await json<Array<Session & { position: number }>>(['session', 'list', '--workspace', to.id]);
      expect(listed.map((l) => [l.id, l.name, l.parent, l.position, l.workspace])).toEqual([
        [x, 'worker', null, 1, to.id],
        [x1, 'x1', x, 2, to.id],
        [s, 'worker-2', null, 3, to.id],
        [child, `child-${n}`, s, 4, to.id],
      ]);
      expect(await json(['session', 'list', '--workspace', from.id])).toEqual([]);
      await vi.waitFor(() => {
        const events = lines.map((line) => JSON.parse(line) as EventMessage);
        expect(events.some((e) => e.event === 'workspace.updated' && e.data.sessions.length === 0)).toBe(true);
        expect(events.some((e) => e.event.startsWith('session.') && (e.data as Session).workspace !== from.id)).toBe(false);
      });
      expect(await json<Session & { position: number }>(['session', 'move', s, '--to-workspace', 'tw-new', '--before', 'worker'])).toMatchObject({ id: s, name: 'worker-2', position: 1 });

      // The same program goes on in the same terminal.
      await ok(['session', 'write', s, 'hello']);
      await ok(['session', 'press', s, 'enter']);
      expect(await waitForRead([s], new RegExp(`got hello in ${pid}`))).toContain(`PID ${pid}`);
      await ok(['status', 'set', s, 'done']);
      expect(await waiting).toMatchObject({ code: 0, stdout: 'done\n' });
      expect(await jsonError(['session', 'read', s, '--workspace', 'tw-old'])).toMatchObject({
        exit: 3,
        message: `Session ${s} is not in workspace tw-old: it is in tw-new (${to.id})`,
      });
    } finally {
      watch.kill('SIGTERM');
    }
    await ok(['workspace', 'close', 'tw-old']);
    await ok(['workspace', 'close', 'tw-new']);
  });

  it('session new follows the calling session after a move; the old MINDAL_WORKSPACE_ID alone is obeyed with a note', async () => {
    const from = await json<Workspace>(['workspace', 'new', 'nw-old', '--cwd', home]);
    const to = await json<Workspace>(['workspace', 'new', 'nw-new', '--cwd', home]);
    const lead = await ok(['session', 'new', '--workspace', from.id, '--name', 'lead']);
    const env = { MINDAL_SESSION_ID: lead, MINDAL_WORKSPACE_ID: from.id };
    const made = (args: string[]): Promise<Session> => json<Session>(['session', 'new', ...args], { env });

    // Before the move: with and without --workspace the same, and nothing on stderr.
    expect(await made(['--name', 'h1'])).toMatchObject({ workspace: from.id, parent: lead, owner: lead });
    const before = await cli(['session', 'new', '--workspace', from.id, '--name', 'left', '--top'], { env });
    expect(before).toMatchObject({ code: 0, stderr: '' });
    const left = before.stdout.trim();

    await ok(['session', 'move', lead, '--to-workspace', 'nw-new']);
    // The running shell still has the old value.
    await ok(['session', 'write', lead, 'echo "WS=$MINDAL_WORKSPACE_ID."']);
    await ok(['session', 'press', lead, 'enter']);
    await waitForRead([lead], new RegExp(`WS=${from.id}\\.`));

    // Without --workspace: the calling session's current workspace, or that of the session given by ID.
    expect(await made(['--name', 'h2'])).toMatchObject({ workspace: to.id, parent: lead, owner: lead, userInput: 'locked' });
    expect(await made(['--name', 'pane', '--split-of', lead])).toMatchObject({ workspace: to.id, parent: null, splitPlace: 2 });
    expect(await made(['--split-of', left])).toMatchObject({ workspace: from.id, splitPlace: 2 });
    expect(await made(['--parent', left])).toMatchObject({ workspace: from.id, parent: left, owner: lead });

    // The older recipe with a session given by ID: that session's workspace, nothing on stderr.
    const recipe = await cli(['session', 'new', '--workspace', from.id, '--split-of', lead, '--name', 'tester'], { env });
    expect(recipe).toMatchObject({ code: 0, stderr: '', stdout: expect.stringMatching(/^s_[a-z0-9]+\n$/) });
    expect((await json<Session[]>(['session', 'list', '--workspace', to.id])).find((s) => s.id === recipe.stdout.trim())).toMatchObject({ name: 'tester', splitPlace: 2 });
    expect(await made(['--workspace', from.id, '--parent', lead, '--name', 'h3'])).toMatchObject({ workspace: to.id, parent: lead });

    // The old ID alone is obeyed: a top-level session there, the note on stderr, stdout as always.
    const note = 'Note: created in "nw-old"; this session is now in "nw-new" (leave out --workspace to create it there)\n';
    const plain = await cli(['session', 'new', '--workspace', from.id], { env });
    expect(plain).toMatchObject({ code: 0, stderr: note, stdout: expect.stringMatching(/^s_[a-z0-9]+\n$/) });
    const asJson = await cli(['session', 'new', '--workspace', from.id, '--json'], { env });
    expect(asJson).toMatchObject({ code: 0, stderr: note });
    expect(JSON.parse(asJson.stdout)).toMatchObject({ workspace: from.id, parent: null, owner: lead });

    // Another explicit workspace is obeyed without a note; a session elsewhere is an error there as before.
    const byName = await cli(['session', 'new', '--workspace', 'nw-old'], { env });
    expect(byName).toMatchObject({ code: 0, stderr: '' });
    expect(await cli(['session', 'new', '--workspace', 'nw-old', '--split-of', lead], { env })).toMatchObject({ code: 2, stdout: '' });
    expect(await cli(['session', 'new', '--workspace', 'nw-old', '--parent', lead], { env })).toMatchObject({ code: 3, stdout: '' });
    // Outside a session nothing is guessed.
    expect(await jsonError(['session', 'new'])).toEqual({ exit: 2, code: 'invalid_params', message: 'Missing option --workspace <W>' });
    expect((await jsonError(['session', 'new', '--split-of', lead])).exit).toBe(2);
    expect((await cli(['session', 'new', '--workspace', from.id, '--split-of', lead], { env: { MINDAL_WORKSPACE_ID: from.id } })).code).toBe(2);

    // The old workspace closed: the recipe with an ID works on, the old ID alone says where the session is.
    await ok(['workspace', 'close', from.id]);
    expect(await made(['--workspace', from.id, '--split-of', lead])).toMatchObject({ workspace: to.id, splitPlace: 2 });
    expect(await made([])).toMatchObject({ workspace: to.id, parent: lead });
    const hint = `Workspace not found: ${from.id}; this session is now in "nw-new" (leave out --workspace to create it there)`;
    expect(await cli(['session', 'new', '--workspace', from.id], { env })).toEqual({ code: 3, stdout: '', stderr: `mindal: ${hint}\n` });
    const closed = await cli(['session', 'new', '--workspace', from.id, '--json'], { env });
    expect(closed).toMatchObject({ code: 3, stderr: '' });
    expect(JSON.parse(closed.stdout)).toEqual({ error: { code: 'not_found', message: hint } });
    await ok(['workspace', 'close', to.id]);
  });

  it('shows workspaces.reordered in events, also with --workspace, and keeps the order after a restart', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'ev-a', '--cwd', home]);
    await ok(['workspace', 'new', 'ev-b', '--cwd', home]);
    const env = { ...sanitizedEnv(), HOME: home, MINDAL_DATA_DIR: dataDir };
    const children = [[], ['--workspace', 'ev-b']].map((extra) => {
      const child = spawn(process.execPath, [CLI, 'events', ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const lines: string[] = [];
      createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
      return { child, lines };
    });
    try {
      let to = 'last';
      await vi.waitFor(
        async () => {
          await ok(['workspace', 'move', ws.id, '--to', to]);
          to = to === 'last' ? '1' : 'last';
          for (const { lines } of children) if (!lines.some((l) => l.includes('"workspaces.reordered"'))) throw new Error('no event yet');
        },
        { timeout: 10_000, interval: 200 },
      );
      const event = JSON.parse(children[1]!.lines.find((l) => l.includes('"workspaces.reordered"'))!) as EventMessage;
      expect((event.data as { order: string[] }).order).toContain(ws.id);
    } finally {
      for (const { child } of children) child.kill('SIGTERM');
    }

    // A restart keeps the order.
    const restartRoot = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-mv-')));
    let first: RunCore | undefined = await startRunCore(restartRoot);
    let second: RunCore | undefined;
    try {
      const names = async (c: RunCore) => JSON.parse((await c.cli(['workspace', 'list', '--json'])).stdout).map((w: Workspace) => w.name) as string[];
      for (const name of ['r-a', 'r-b', 'r-c']) expect((await first.cli(['workspace', 'new', name, '--cwd', restartRoot])).code).toBe(0);
      expect((await first.cli(['workspace', 'move', 'r-a', '--to', 'last'])).code).toBe(0);
      const before = await names(first);
      expect(before.slice(-3)).toEqual(['r-b', 'r-c', 'r-a']);
      await first.stop();
      first = undefined;
      second = await startRunCore(restartRoot);
      expect(await names(second)).toEqual(before);
    } finally {
      await first?.stop();
      await second?.stop();
      rmSync(restartRoot, { recursive: true, force: true });
    }
  });

  it('streams events as JSON lines', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'events-ws', '--cwd', home]);
    const env = { ...sanitizedEnv(), HOME: home, MINDAL_DATA_DIR: dataDir };
    const child = spawn(process.execPath, [CLI, 'events', '--workspace', 'events-ws'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const lines: string[] = [];
      createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
      // The subscription is made once the CLI has connected: create sessions until one shows.
      let id = '';
      await vi.waitFor(
        async () => {
          if (lines.length === 0) id = await ok(['session', 'new', '--workspace', ws.id]);
          if (!lines.some((l) => l.includes(id))) throw new Error('no event yet');
        },
        { timeout: 10_000, interval: 200 },
      );
      const created = lines.map((l) => JSON.parse(l) as EventMessage).find((m) => m.event === 'session.created' && m.data.id === id);
      expect(created?.data).toMatchObject({ workspace: ws.id });
      // Events of other workspaces are not shown.
      await ok(['workspace', 'new', 'other-ws', '--cwd', home]);
      await ok(['status', 'set', id, 'done']);
      await vi.waitFor(() => expect(lines.some((l) => l.includes('"session.status"'))).toBe(true));
      expect(lines.some((l) => l.includes('other-ws'))).toBe(false);
    } finally {
      child.kill('SIGTERM');
    }
  });

  it('creates settings.yaml at the start and sends settings.changed when it changes', async () => {
    const path = join(dataDir, 'settings.yaml');
    expect(readFileSync(path, 'utf8')).toBe(DEFAULT_SETTINGS_TEXT);
    const client = await MindalClient.connect(core!.socket);
    try {
      const changes: SettingsState[] = [];
      await client.subscribe({}, (message) => {
        if (message.event === 'settings.changed') changes.push(message.data);
      });
      // Through the CLI, which edits the file without asking the app.
      expect(await ok(['settings', 'set', 'bar.height', '40'])).toBe(`bar.height set in ${path}`);
      await vi.waitFor(() => expect(changes.at(-1)?.values.bar.height).toBe(40), { timeout: 5000 });
      expect(changes.at(-1)?.errors).toEqual([]);
      // A hand edit with a wrong value: its default, and the problem.
      writeFileSync(path, 'bar:\n  height: 40\n  font-size: 99\n');
      await vi.waitFor(() => expect(changes.at(-1)?.errors).toEqual(['settings.yaml: bar.font-size must be a whole number from 9 to 20; 12 is used']), { timeout: 5000 });
      expect(changes.at(-1)?.values.bar).toEqual({ height: 40, 'font-size': 12, color: '#d4d4d4' });
    } finally {
      client.close();
      writeFileSync(path, DEFAULT_SETTINGS_TEXT);
    }
  });

  it('finds the socket through MINDAL_SOCKET', async () => {
    const listed = await json<Workspace[]>(['workspace', 'list'], { env: { MINDAL_DATA_DIR: emptyDataDir, MINDAL_SOCKET: core!.socket } });
    expect(listed.length).toBeGreaterThan(0);
  });

  it('falls back to socket-path when MINDAL_SOCKET names a socket nobody listens on', async () => {
    // A session of an earlier run: its MINDAL_SOCKET is gone, MINDAL_DATA_DIR names the running core's folder.
    const listed = await json<Session[]>(['session', 'list'], { env: { MINDAL_SOCKET: join(emptyDataDir, 'gone.sock') } });
    expect(Array.isArray(listed)).toBe(true);
  });

  it('shows a diff from stdin over a session, and another one in its place', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'diff-ws', '--cwd', home]);
    const id = await ok(['session', 'new', '--workspace', ws.id, '--name', 'diffed']);
    const diff = (line: string): string => `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+${line}\n`;
    const viewer = async (): Promise<unknown> => (await json<Session[]>(['session', 'list'])).find((session) => session.id === id)!.viewer;
    const refused = async (input: string, message: RegExp): Promise<void> => {
      const result = await cli(['view', 'diff', id], { input });
      expect(result).toMatchObject({ code: 2, stdout: '' });
      expect(result.stderr).toMatch(message);
      expect(result.stderr).toContain("Run 'mindal view diff --help' for usage.");
    };
    await refused('', /the diff is empty/);
    await refused('no changes here\n', /not a diff/);
    expect(await viewer()).toBeNull();

    expect(await ok(['view', 'diff', id], { input: diff('b') })).toBe('diff Changes');
    const shown = { kind: 'diff', target: 'Changes', js: false, revision: 1, line: null, column: null };
    expect(await viewer()).toEqual(shown);
    const again = JSON.parse(await ok(['view', 'diff', id, '--title', 'Second try', '--json'], { input: diff('c') })) as unknown;
    expect(again).toEqual({ ...shown, target: 'Second try', revision: 2 });
    // A refused one leaves the open diff.
    await refused('', /the diff is empty/);
    expect(await viewer()).toEqual(again);
    expect((await cli(['view', 'diff', 's_0000'], { input: diff('b') })).code).toBe(3);
    await ok(['view', 'close', id]);
    expect(await viewer()).toBeNull();
  });

  it('opens and closes a viewer over a session: markdown, HTML, URL, --json, session list', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'view-ws', '--cwd', home]);
    const id = await ok(['session', 'new', '--workspace', ws.id, '--name', 'viewed']);
    const pages = join(root, 'pages');
    mkdirSync(join(pages, 'sub'), { recursive: true });
    writeFileSync(join(pages, 'plan.md'), '# Plan\n');
    writeFileSync(join(pages, 'report.html'), '<h1>Report</h1>');
    writeFileSync(join(pages, 'log.txt'), 'log');
    writeFileSync(join(pages, 'tool'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0]));
    writeFileSync(join(pages, 'pic.png'), 'x');

    // A relative path is taken from the CLI's folder; the text output is the kind and the target.
    expect(await ok(['view', 'open', id, 'plan.md'], { cwd: pages })).toBe(`markdown ${join(pages, 'plan.md')}`);
    let listed = await json<Session[]>(['session', 'list', '--workspace', ws.id]);
    expect(listed[0]!.viewer).toEqual({ kind: 'markdown', target: join(pages, 'plan.md'), js: false, revision: 1, line: null, column: null });
    // The same target again reloads it (a new revision); --json prints the viewer, without a token.
    const again = await json<Record<string, unknown>>(['view', 'open', 'viewed', '../plan.md', '--workspace', 'view-ws'], { cwd: join(pages, 'sub') });
    expect(again).toEqual({ kind: 'markdown', target: join(pages, 'plan.md'), js: false, revision: 2, line: null, column: null });
    // Another target replaces it.
    expect(await json(['view', 'open', id, join(pages, 'report.html'), '--js'])).toEqual({ kind: 'html', target: join(pages, 'report.html'), js: true, revision: 1, line: null, column: null });
    // A text file, at a line and again without one.
    const text = { kind: 'text', target: join(pages, 'log.txt'), js: false };
    expect(await json(['view', 'open', id, join(pages, 'log.txt'), '--line', '1:2'])).toEqual({ ...text, revision: 1, line: 1, column: 2 });
    expect(await json(['view', 'open', id, join(pages, 'log.txt')])).toEqual({ ...text, revision: 2, line: null, column: null });
    expect(await ok(['view', 'open', id, 'http://127.0.0.1:9'])).toBe('url http://127.0.0.1:9/');
    listed = await json<Session[]>(['session', 'list', '--workspace', ws.id]);
    expect(listed[0]!.viewer).toEqual({ kind: 'url', target: 'http://127.0.0.1:9/', js: false, revision: 1, line: null, column: null });

    // Closing prints nothing (null with --json), and succeeds again without a viewer.
    expect(await ok(['view', 'close', id])).toBe('');
    expect(await json(['view', 'close', 'viewed', '--workspace', 'view-ws'])).toBeNull();
    expect(await ok(['view', 'close', id])).toBe('');
    expect((await json<Session[]>(['session', 'list', '--workspace', ws.id]))[0]!.viewer).toBeNull();

    // Bad targets: exit 2 (checked before connecting); an unknown session: exit 3.
    const refused = async (args: string[], message: RegExp): Promise<void> => {
      const result = await cli(['view', 'open', ...args], { cwd: pages });
      expect(result, args.join(' ')).toMatchObject({ code: 2, stdout: '' });
      expect(result.stderr).toMatch(message);
    };
    await refused([id, 'missing.md'], /^mindal: File not found: .*missing\.md\nRun 'mindal view open --help' for usage\.\n$/);
    await refused([id, 'tool'], /^mindal: cannot show .*tool: it is not a text file; the viewer shows markdown files/);
    await refused([id, 'pic.png'], /a picture, sound or video opens only by a click on its path/);
    await refused([id, 'log.txt:42'], /to open log\.txt at that line: log\.txt --line 42/);
    await refused([id, 'log.txt:0'], /\(open log\.txt without the position\)/);
    await refused([id, 'log.txt', '--line', '0'], /--line must be/);
    await refused([id, 'plan.md', '--line', '3'], /--line applies to text files only/);
    await refused([id, 'ftp://example.com/plan.md'], /cannot show ftp:\/\/example\.com\/plan\.md/);
    await refused([id, 'plan.md', '--js'], /--js applies to HTML files only/);
    await refused([id, 'sub'], /Not a file: .*sub/);
    expect(await jsonError(['view', 'open', id, join(pages, 'tool')])).toMatchObject({ exit: 2, code: 'invalid_params' });
    expect(await jsonError(['view', 'open', 's_zzzz', join(pages, 'plan.md')])).toMatchObject({ exit: 3, code: 'not_found' });
    expect(await jsonError(['view', 'open', 'ghost', join(pages, 'plan.md'), '--workspace', 'view-ws'])).toMatchObject({ exit: 3, code: 'not_found' });
    expect(await jsonError(['view', 'close', 's_zzzz'])).toMatchObject({ exit: 3, code: 'not_found' });

    // Closing the session takes its viewer with it.
    await ok(['view', 'open', id, join(pages, 'plan.md')]);
    expect(await json<Session>(['session', 'close', id])).toMatchObject({ id, viewer: null });
    await ok(['workspace', 'close', ws.id]);
  });

  it('exits 3 for unknown or ambiguous targets', async () => {
    await ok(['workspace', 'new', 'dup', '--cwd', home]);
    await ok(['workspace', 'new', 'dup', '--cwd', home]);
    expect(await jsonError(['session', 'list', '--workspace', 'dup'])).toMatchObject({ exit: 3, code: 'ambiguous' });
    expect(await jsonError(['session', 'new', '--workspace', 'dup'])).toMatchObject({ exit: 3, code: 'ambiguous' });
    expect(await jsonError(['workspace', 'close', 'nope'])).toMatchObject({ exit: 3, code: 'not_found' });
    expect(await jsonError(['session', 'read', 's_zzzz'])).toMatchObject({ exit: 3, code: 'not_found' });
    expect(await jsonError(['session', 'read', 'ghost', '--workspace', 'demo'])).toMatchObject({ exit: 3, code: 'not_found' });
    const plain = await cli(['session', 'press', 's_zzzz', 'enter']);
    expect(plain).toMatchObject({ code: 3, stdout: '' });
    expect(plain.stderr).toBe('mindal: Session not found: s_zzzz\n');
  });

  it('exits 2 for bad arguments, also those the server rejects', async () => {
    expect(await jsonError(['session', 'read', 'worker'])).toMatchObject({ exit: 2, code: 'invalid_params' });
    expect(await jsonError(['workspace', 'new', 's_abcd'])).toMatchObject({ exit: 2, code: 'invalid_params' });
    expect(await jsonError(['session', 'press', 's_zzzz', 'enter', 'extra'])).toMatchObject({ exit: 2, code: 'invalid_params' });
    const ws = await json<Workspace>(['workspace', 'new', 'args-ws', '--cwd', home]);
    const id = await ok(['session', 'new', '--workspace', ws.id]);
    expect(await jsonError(['session', 'press', id, 'hyperspace'])).toMatchObject({ exit: 2, code: 'invalid_params' });
    expect(await jsonError(['session', 'write', id, 'x', '--timeout', '3000000'])).toMatchObject({ exit: 2, code: 'invalid_params' });
    expect(await jsonError(['session', 'wait', id, '--exit', '--timeout', '3000000'])).toMatchObject({ exit: 2, code: 'invalid_params' });
    expect((await cli(['session', 'wait', id])).code).toBe(2);
  });

  it('prints valid JSON for every command', async () => {
    const ws = await json<Workspace>(['workspace', 'new', 'json-ws', '--cwd', home]);
    expect(ws.name).toBe('json-ws');
    expect(Array.isArray(await json(['workspace', 'list']))).toBe(true);
    expect(await json<Workspace>(['workspace', 'rename', ws.id, 'json-ws2'])).toMatchObject({ id: ws.id, name: 'json-ws2' });
    const s = await json<Session>(['session', 'new', '--workspace', ws.id, '--name', 'j']);
    expect(Array.isArray(await json(['session', 'list']))).toBe(true);
    expect(await json(['session', 'write', s.id, 'echo json'])).toEqual({ ok: true });
    expect(await json(['session', 'press', s.id, 'enter'])).toEqual({ ok: true });
    expect(await json(['session', 'read', s.id, '--lines', '5'])).toHaveProperty('text');
    expect(await json<Session>(['status', 'set', s.id, 'done'])).toMatchObject({ id: s.id, status: { state: 'done' } });
    expect(await json(['session', 'wait', s.id, '--status', 'done'])).toEqual({ status: 'done' });
    expect(await json<Session>(['session', 'rename', s.id, 'j2'])).toMatchObject({ name: 'j2' });
    expect(await json<Session>(['session', 'close', s.id])).toMatchObject({ id: s.id });
    expect(await json<Workspace>(['workspace', 'close', ws.id])).toMatchObject({ id: ws.id });
    expect(await json(['skill', 'show'])).toHaveProperty('text');
    expect(await json(['setup', 'claude'], { env: { CLAUDE_CONFIG_DIR: join(root, 'claude') } })).toHaveProperty('installed');
    expect(await json(['--help'])).toHaveProperty('help');
  });
});

describe.runIf(posix)('mindal session reopen against run-core', () => {
  const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
  // Its own Mindal: a temp Claude config folder and a fake `claude` first on PATH, restarted below.
  const reopenRoot = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-ro-')));
  const config = join(reopenRoot, 'claude');
  const fakeBin = join(reopenRoot, 'fake-bin');
  const proj = join(reopenRoot, 'proj');
  const coreEnv = { CLAUDE_CONFIG_DIR: config, PATH: `${fakeBin}:${process.env.PATH ?? ''}` };
  let rc: RunCore | undefined;
  let counter = 0;

  beforeAll(async () => {
    for (const dir of [config, fakeBin, proj]) mkdirSync(dir, { recursive: true });
    // Prints its arguments, then runs until it reads `quit` (as Claude Code keeps running).
    writeFileSync(join(fakeBin, 'claude'), '#!/bin/bash\necho "FAKE-CLAUDE $*"\nwhile read -r line; do [ "$line" = quit ] && exit 0; done\n');
    chmodSync(join(fakeBin, 'claude'), 0o755);
    rc = await startRunCore(reopenRoot, { env: coreEnv });
  });

  afterAll(async () => {
    await rc?.stop();
    rmSync(reopenRoot, { recursive: true, force: true });
  });

  const run = async (args: string[], extra?: Record<string, string>): Promise<string> => {
    const result = await rc!.cli(args, extra);
    expect(result, result.stderr).toMatchObject({ code: 0 });
    return result.stdout.replace(/\n$/, '');
  };
  const runJson = async <T>(args: string[], extra?: Record<string, string>): Promise<T> => JSON.parse(await run([...args, '--json'], extra)) as T;
  const failure = async (args: string[]): Promise<{ exit: number | null; code: string; message: string }> => {
    const result = await rc!.cli([...args, '--json']);
    return { exit: result.code, ...(JSON.parse(result.stdout) as { error: { code: string; message: string } }).error };
  };
  const readUntil = async (id: string, needle: RegExp): Promise<string> => {
    let text = '';
    await vi.waitFor(
      async () => {
        text = await run(['session', 'read', id]);
        if (!needle.test(text)) throw new Error(`${String(needle)} not in:\n${text}`);
      },
      { timeout: 10_000, interval: 100 },
    );
    return text;
  };
  /** Types a command line into a session and waits for its output. */
  const runIn = async (id: string, line: string, output: RegExp): Promise<void> => {
    await run(['session', 'write', id, line]);
    await run(['session', 'press', id, 'enter']);
    await readUntil(id, output);
  };
  const workspace = async (name: string): Promise<Workspace> => runJson<Workspace>(['workspace', 'new', name, '--cwd', proj]);

  it('brings a closed session back under its ID, name and folder, with its old output, the separator and a new prompt', async () => {
    const ws = await workspace('reopen-ws');
    const s = await runJson<Session>(['session', 'new', '--workspace', ws.id, '--name', 'worker']);
    await runIn(s.id, 'echo before-$((6*7))', /^before-42$/m);
    expect(await run(['session', 'close', s.id])).toBe('');
    expect((await failure(['session', 'read', s.id])).exit).toBe(3);

    expect(await run(['session', 'reopen'])).toBe(s.id);
    const back = (await runJson<Session[]>(['session', 'list', '--workspace', ws.id])).find((x) => x.id === s.id);
    expect(back).toMatchObject({ name: 'worker', cwd: proj, state: 'running', parent: null });
    const text = await readUntil(s.id, /── reopened · \d{4}-\d\d-\d\d \d\d:\d\d ──\n(.*\n)*.*\$/);
    expect(text.indexOf('before-42')).toBeLessThan(text.indexOf('── reopened ·'));
    // A new shell: it runs commands again.
    await runIn(s.id, 'echo after-$((6*8))', /^after-48$/m);

    // --json prints the session as `session new --json` does.
    await run(['session', 'close', s.id]);
    expect(await runJson<Session>(['session', 'reopen', s.id])).toMatchObject({ id: s.id, name: 'worker', workspace: ws.id, mode: 'shell' });
    await run(['workspace', 'close', ws.id]);
  });

  it("brings back a --with-helpers close whole from a helper's ID and prints that ID", async () => {
    const ws = await workspace('reopen-helpers');
    const p = await runJson<Session>(['session', 'new', '--workspace', ws.id, '--name', 'p']);
    const c = await runJson<Session>(['session', 'new', '--workspace', ws.id, '--name', 'c'], { MINDAL_SESSION_ID: p.id });
    const g = await runJson<Session>(['session', 'new', '--workspace', ws.id, '--name', 'g'], { MINDAL_SESSION_ID: c.id });
    await run(['session', 'close', p.id, '--with-helpers']);
    expect(await runJson<Session[]>(['session', 'list', '--workspace', ws.id])).toEqual([]);
    expect(await run(['session', 'reopen', g.id])).toBe(g.id);
    const listed = await runJson<Session[]>(['session', 'list', '--workspace', ws.id]);
    expect(listed.map((x) => [x.id, x.parent])).toEqual([
      [p.id, null],
      [c.id, p.id],
      [g.id, c.id],
    ]);
    await run(['workspace', 'close', ws.id]);
  });

  it('fails with clear errors: nothing to reopen, an unknown ID (exit 3), a name (exit 2)', async () => {
    const empty = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-re-')));
    const other = await startRunCore(empty);
    try {
      const none = await other.cli(['session', 'reopen']);
      expect(none).toMatchObject({ code: 3, stderr: 'mindal: No closed session to reopen\n' });
    } finally {
      await other.stop();
      rmSync(empty, { recursive: true, force: true });
    }
    expect(await failure(['session', 'reopen', 's_zzzz'])).toEqual({ exit: 3, code: 'not_found', message: 'Closed session not found: s_zzzz' });
    expect(await failure(['session', 'reopen', 'worker'])).toEqual({
      exit: 2,
      code: 'invalid_params',
      message: "session reopen takes a closed session's ID (s_…), not a name",
    });
    expect(await failure(['session', 'reopen', 's_a', 's_b'])).toMatchObject({ exit: 2 });
    const help = await run(['session', 'reopen', '--help']);
    expect(help).toContain('Usage: mindal session reopen [<s>] [--json]');
    expect(help).toContain('under its own');
    expect(help).toContain("The window's shortcut reopens only the window's own closes.");
  });

  it('resumes a Claude Code that ran in the session with --resume <id>, with restore.enabled false', async () => {
    const ws = await workspace('reopen-claude');
    const s = await runJson<Session>(['session', 'new', '--workspace', ws.id, '--name', 'agent']);
    await runIn(s.id, 'claude --model opus "do the task"', /FAKE-CLAUDE --model opus do the task/);
    // Claude's status line reports its session id.
    const reported = await runProcess(
      process.execPath,
      [CLI, 'bar', 'report'],
      claudeEnv(join(reopenRoot, `c${++counter}`), { MINDAL_SOCKET: rc!.socket, MINDAL_SESSION_ID: s.id, MINDAL_DATA_DIR: rc!.dataDir }),
      reopenRoot,
      JSON.stringify({ session_id: CLAUDE_ID }),
    );
    expect(reported, reported.stderr).toMatchObject({ code: 0 });
    const conversation = join(config, 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(conversation, { recursive: true });
    writeFileSync(join(conversation, `${CLAUDE_ID}.jsonl`), '{"type":"user"}\n');
    expect(readFileSync(join(rc!.dataDir, 'settings.yaml'), 'utf8')).toMatch(/enabled: false/);

    await run(['session', 'close', s.id]);
    await run(['session', 'reopen', s.id]);
    const text = await readUntil(s.id, new RegExp(`FAKE-CLAUDE --model opus --resume ${CLAUDE_ID}`));
    expect(text.indexOf('── reopened ·')).toBeLessThan(text.lastIndexOf('FAKE-CLAUDE'));
    await run(['session', 'write', s.id, 'quit']);
    await run(['session', 'press', s.id, 'enter']);
    await run(['workspace', 'close', ws.id]);
  });

  it('reopens a session closed before a restart', async () => {
    const ws = await workspace('reopen-restart');
    const s = await runJson<Session>(['session', 'new', '--workspace', ws.id, '--name', 'kept']);
    await runIn(s.id, 'echo first-run-$((3*3))', /^first-run-9$/m);
    await run(['session', 'close', s.id]);
    await rc!.stop();
    rc = await startRunCore(reopenRoot, { env: coreEnv });
    expect(await run(['session', 'reopen', s.id])).toBe(s.id);
    const text = await readUntil(s.id, /── reopened ·/);
    expect(text).toMatch(/^first-run-9$/m);
    await run(['workspace', 'close', ws.id]);
  });
});

describe('mindal CLI without a running Mindal', () => {
  const env = { MINDAL_DATA_DIR: emptyDataDir };
  const serverCommands = [
    ['workspace', 'list'],
    ['workspace', 'new', 'x'],
    ['workspace', 'rename', 'x', 'y'],
    ['workspace', 'close', 'x'],
    ['session', 'list'],
    ['session', 'new', '--workspace', 'x'],
    ['session', 'read', 's_abcd'],
    ['session', 'write', 's_abcd', 'text'],
    ['session', 'press', 's_abcd', 'enter'],
    ['session', 'wait', 's_abcd', '--status', 'done'],
    ['session', 'wait', 's_abcd', '--exit'],
    ['session', 'rename', 's_abcd', 'y'],
    ['session', 'close', 's_abcd'],
    ['session', 'unsplit', 's_abcd'],
    ['session', 'join', 's_abcd', '--split-of', 's_efgh'],
    ['session', 'reopen'],
    ['session', 'reopen', 's_abcd'],
    ['status', 'set', 's_abcd', 'done'],
    ['events'],
  ];

  it.each(serverCommands)('exits 4 for %s %s', async (...args) => {
    const plain = await cli(args, { env });
    expect(plain).toMatchObject({ code: 4, stdout: '', stderr: 'mindal: Mindal is not running\n' });
    const asJson = await cli([...args, '--json'], { env });
    expect(asJson.code).toBe(4);
    expect(JSON.parse(asJson.stdout)).toEqual({ error: { code: 'not_running', message: 'Mindal is not running' } });
  });

  it('exits 4 when MINDAL_SOCKET names a socket nobody listens on', async () => {
    const result = await cli(['session', 'list'], { env: { ...env, MINDAL_SOCKET: join(emptyDataDir, 'gone.sock') } });
    expect(result.code).toBe(4);
  });

  it('runs skill show and setup claude', async () => {
    const skill = await cli(['skill', 'show'], { env });
    expect(skill).toMatchObject({ code: 0, stderr: '' });
    expect(skill.stdout).toContain('Mindal');
    const config = join(root, 'claude-setup');
    const setup = await cli(['setup', 'claude', '--json'], { env: { ...env, CLAUDE_CONFIG_DIR: config } });
    expect(setup.code).toBe(0);
    expect(JSON.parse(setup.stdout)).toMatchObject({ installed: true, changed: true, configDir: config, shim: hostShim(join(emptyDataDir, 'bin', 'mindal')) });
    const settings = JSON.parse(readFileSync(join(config, 'settings.json'), 'utf8')) as { hooks: Record<string, unknown[]> };
    expect(Object.keys(settings.hooks)).toEqual(['UserPromptSubmit', 'PostToolUse', 'Notification', 'PermissionRequest', 'Stop', 'SessionEnd']);
    expect(readFileSync(join(config, 'skills', 'mindal', 'SKILL.md'), 'utf8')).toContain('mindal skill show');
    const again = await cli(['setup', 'claude'], { env: { ...env, CLAUDE_CONFIG_DIR: config } });
    expect(again).toMatchObject({ code: 0, stderr: '' });
    expect(again.stdout).toContain('nothing was changed');
  });

  it('prints and changes the settings without Mindal, keeping comments and refusing bad input', async () => {
    const settingsDir = join(root, 'settings-only');
    const path = join(settingsDir, 'settings.yaml');
    const senv = { MINDAL_DATA_DIR: settingsDir };
    // No file yet: the defaults.
    expect(await ok(['settings'], { env: senv })).toBe(
      [
        `Settings: ${path} (not there yet: the defaults)`,
        '  bar.height:             28  (default 28, 20–48 px)',
        '  bar.font-size:          12  (default 12, 9–20 px)',
        '  bar.color:              #d4d4d4  (default #d4d4d4, #rgb or #rrggbb)',
        '  restore.enabled:        false  (default false, true or false)',
        '  restore.commands:       [claude]  (default [claude], list of program names)',
        '  notifications.statuses: []  (default [], list of blocked, done)',
        '  notifications.sound:    false  (default false, true or false)',
        `  terminal.font-family:   ${DEFAULT_TERMINAL_FONT_FAMILY}  (default ${DEFAULT_TERMINAL_FONT_FAMILY}, a font list)`,
        '  terminal.font-size:     13  (default 13, 6–48 px)',
        '  terminal.theme:         dark  (default dark, dark, light or a theme file)',
        '  terminal.shell:         default  (default default, a choice (pwsh, cmd, …) or a path or command line)',
      ].join('\n'),
    );
    // `set` writes the default file with the one change.
    expect(await json(['settings', 'set', 'bar.font-size', '16'], { env: senv })).toEqual({
      path,
      values: { ...defaultSettings(), bar: { height: 28, 'font-size': 16, color: '#d4d4d4' } },
      errors: [],
    });
    expect(readFileSync(path, 'utf8')).toBe(DEFAULT_SETTINGS_TEXT.replace('font-size: 12', 'font-size: 16'));
    expect(await ok(['settings', 'set', 'bar.color', '#FFFFFF'], { env: senv })).toBe(`bar.color set in ${path}`);
    expect(await json(['settings'], { env: senv })).toEqual({
      path,
      values: { ...defaultSettings(), bar: { height: 28, 'font-size': 16, color: '#ffffff' } },
      errors: [],
    });
    expect(readFileSync(path, 'utf8')).toContain('# session bar text colour');

    // Booleans, lists (comma-separated, '' for the empty list) and strings.
    expect(await ok(['settings', 'set', 'notifications.statuses', 'blocked,done'], { env: senv })).toBe(`notifications.statuses set in ${path}`);
    expect(readFileSync(path, 'utf8')).toContain('  statuses: [blocked, done] # notify when');
    expect(await ok(['settings', 'set', 'restore.enabled', 'true'], { env: senv })).toBe(`restore.enabled set in ${path}`);
    expect(await ok(['settings', 'set', 'restore.commands', ''], { env: senv })).toBe(`restore.commands set in ${path}`);
    expect(await ok(['settings', 'set', 'terminal.theme', 'light'], { env: senv })).toBe(`terminal.theme set in ${path}`);
    expect(await ok(['settings', 'set', 'terminal.font-family', 'JetBrains Mono, monospace'], { env: senv })).toBe(`terminal.font-family set in ${path}`);
    expect(await ok(['settings', 'set', 'terminal.shell', '/bin/sh'], { env: senv })).toBe(`terminal.shell set in ${path}`);
    expect(readFileSync(path, 'utf8')).toMatch(/^ {2}shell: "\/bin\/sh" +# shell of new sessions/m);
    // An empty shell is refused; any other value is taken (whether it exists shows when a session starts).
    expect(await cli(['settings', 'set', 'terminal.shell', ' '], { env: senv })).toMatchObject({ code: 2 });
    const lists = await json<{ values: AppSettings }>(['settings'], { env: senv });
    expect(lists.values.restore).toEqual({ enabled: true, commands: [] });
    expect(lists.values.notifications).toEqual({ statuses: ['blocked', 'done'], sound: false });
    expect(lists.values.terminal).toEqual({ 'font-family': 'JetBrains Mono, monospace', 'font-size': 13, theme: 'light', shell: '/bin/sh' });
    const shownLists = await ok(['settings'], { env: senv });
    expect(shownLists).toContain('  notifications.statuses: [blocked, done]  (default [], list of blocked, done)');
    expect(shownLists).toContain('  restore.commands:       []  (default [claude], list of program names)');
    const badList = await cli(['settings', 'set', 'notifications.statuses', 'blocked,working'], { env: senv });
    expect(badList).toMatchObject({
      code: 2,
      stderr: "mindal: notifications.statuses must be a list of blocked, done separated by commas (like blocked,done or ''): blocked,working\nRun 'mindal settings set --help' for usage.\n",
    });
    // The file's bracket form works on the command line too; brackets never end up in an item.
    expect(await ok(['settings', 'set', 'notifications.statuses', '[done]'], { env: senv })).toBe(`notifications.statuses set in ${path}`);
    expect(await ok(['settings', 'set', 'restore.commands', '[claude, codex]'], { env: senv })).toBe(`restore.commands set in ${path}`);
    const bracketed = await json<{ values: AppSettings }>(['settings'], { env: senv });
    expect(bracketed.values.notifications.statuses).toEqual(['done']);
    expect(bracketed.values.restore.commands).toEqual(['claude', 'codex']);
    expect(await ok(['settings', 'set', 'restore.commands', '[]'], { env: senv })).toBe(`restore.commands set in ${path}`);
    expect((await json<{ values: AppSettings }>(['settings'], { env: senv })).values.restore.commands).toEqual([]);
    for (const bad of ['[claude', '#x', 'claude, -c']) expect((await cli(['settings', 'set', 'restore.commands', bad], { env: senv })).code).toBe(2);
    expect((await cli(['settings', 'set', 'restore.enabled', 'yes'], { env: senv })).code).toBe(2);
    // The help lists every key with its default.
    const help = await ok(['settings', 'set', '--help'], { env: senv });
    for (const spec of SETTINGS) expect(help).toContain(`  ${spec.key.padEnd(22)} ${spec.range} (default ${showValue(spec.default)})`);
    expect(help).toContain("'' sets the empty list");
    const listHelp = await ok(['settings', '--help'], { env: senv });
    for (const spec of SETTINGS) expect(listHelp).toContain(`  ${spec.key.padEnd(22)} ${spec.comment} (default ${showValue(spec.default)})`);

    // Refusals are usage errors and write nothing.
    const before = readFileSync(path, 'utf8');
    const tall = await cli(['settings', 'set', 'bar.height', '100'], { env: senv });
    expect(tall).toMatchObject({ code: 2, stdout: '', stderr: "mindal: bar.height must be a whole number from 20 to 48: 100\nRun 'mindal settings set --help' for usage.\n" });
    const unknown = await cli(['settings', 'set', 'bar.width', '3', '--json'], { env: senv });
    expect(unknown.code).toBe(2);
    expect(JSON.parse(unknown.stdout)).toEqual({
      error: { code: 'invalid_params', message: `Unknown setting: bar.width (the settings are ${SETTINGS.map((spec) => spec.key).join(', ')})` },
    });
    expect(readFileSync(path, 'utf8')).toBe(before);

    // A file that does not parse is left as it is.
    const broken = 'bar:\n  height: 30\n height: 3\n';
    writeFileSync(path, broken);
    const refused = await cli(['settings', 'set', 'bar.height', '30'], { env: senv });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('settings.yaml does not parse: All mapping items must start at the same column at line 3, column 1; settings.yaml was not changed');
    expect(readFileSync(path, 'utf8')).toBe(broken);
    const shown = await cli(['settings'], { env: senv });
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain('Problems:\n  settings.yaml: All mapping items must start at the same column at line 3, column 1; the defaults are used');
  });

  it('names a missing or broken theme file in settings set and settings', async () => {
    const settingsDir = join(root, 'settings-theme');
    const path = join(settingsDir, 'settings.yaml');
    const senv = { MINDAL_DATA_DIR: settingsDir };
    expect(await ok(['settings', 'set', 'terminal.theme', 'paper'], { env: senv })).toBe(
      `terminal.theme set in ${path}\nthemes/paper.json: not found (terminal.theme is paper); the dark theme is used`,
    );
    mkdirSync(join(settingsDir, 'themes'));
    writeFileSync(join(settingsDir, 'themes', 'paper.json'), '{"background": "#fff", "glow": "#000"}');
    expect(await ok(['settings'], { env: senv })).toContain('Problems:\n  themes/paper.json: unknown key glow');
    writeFileSync(join(settingsDir, 'themes', 'paper.json'), '{"background": "#fff"}');
    expect(await json(['settings'], { env: senv })).toMatchObject({ errors: [] });
    // A bad theme name is refused before anything is written.
    expect((await cli(['settings', 'set', 'terminal.theme', '../x'], { env: senv })).code).toBe(2);
  });

  it('settings set writes through a symbolic link, which stays a link', async () => {
    const settingsDir = join(root, 'settings-link');
    const dotfiles = join(root, 'dotfiles');
    mkdirSync(settingsDir);
    mkdirSync(dotfiles);
    const target = join(dotfiles, 'mindal.yaml');
    writeFileSync(target, DEFAULT_SETTINGS_TEXT);
    const path = join(settingsDir, 'settings.yaml');
    symlinkSync(target, path);
    expect(await ok(['settings', 'set', 'bar.height', '30'], { env: { MINDAL_DATA_DIR: settingsDir } })).toBe(`bar.height set in ${path}`);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(DEFAULT_SETTINGS_TEXT.replace('height: 28', 'height: 30'));
  });

  it('exits 2 for bad arguments before looking for Mindal', async () => {
    expect((await cli(['session', 'read'], { env })).code).toBe(2);
    expect(await cli(['session', 'new', '--workspace', 'x', '--parent', 's_abcd', '--top'], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('--parent or --top') });
    expect((await cli(['session', 'new', '--workspace', 'x', '--parent='], { env })).code).toBe(2);
    expect(await cli(['session', 'new'], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('Missing option --workspace <W>') });
    expect(await cli(['session', 'new', '--workspace', 'x', '--split-of='], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('--split-of needs a session') });
    expect(await cli(['session', 'new', '--workspace', 'x', '--shell', '/bin/sh', '--exec', 'true'], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('Give either --exec or --shell, not both') });
    expect(await cli(['session', 'new', '--workspace', 'x', '--shell', ' '], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('--shell needs a shell') });
    expect((await cli(['session', 'unsplit'], { env })).code).toBe(2);
    expect(await cli(['session', 'join', 's_abcd'], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('Missing option --split-of <s>') });
    expect(await cli(['session', 'join', 's_abcd', '--split-of='], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('--split-of needs a session') });
    expect(await cli(['session', 'join', 's_abcd', '--split-of', ' '], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('--split-of needs a session') });
    expect((await cli(['session', 'join', '--split-of', 's_abcd'], { env })).code).toBe(2);
    expect(await cli(['session', 'reopen', 'worker'], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('not a name') });
    expect(await cli(['view', 'open', 's_abcd', 'missing.md'], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('File not found') });
    expect(await cli(['view', 'open', 's_abcd', 'ftp://example.com/'], { env })).toMatchObject({ code: 2, stderr: expect.stringContaining('cannot show ftp://example.com/') });
    expect((await cli(['view', 'open', 's_abcd'], { env })).code).toBe(2);
    expect((await cli(['nope'], { env })).code).toBe(2);
  });
});
