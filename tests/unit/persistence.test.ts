// Persistence: atomic state writes, debouncing, validation, corrupt files and history snapshots.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Model, type ModelState } from '../../src/core/model';
import { fileTimestamp, parseSavedState, Persistence, writeFileAtomic, writeFileAtomicAsync } from '../../src/core/persistence';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mindal-persist-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function sampleState(): ModelState {
  const model = new Model({ defaultCwd: '/home/u', now: () => 1 });
  const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
  const a = model.createSession({ workspace: ws.id });
  model.createSession({ workspace: ws.id, exec: 'sleep 5', owner: a.id });
  const gone = model.createSession({ workspace: ws.id });
  model.closeSession({ session: gone.id });
  return model.exportState();
}

function makePersistence(state: () => ModelState = sampleState, extra: { debounceMs?: number; now?: () => Date } = {}) {
  const getState = vi.fn(state);
  return { persistence: new Persistence({ dataDir: dir, getState, ...extra }), getState };
}

describe('writeFileAtomic', () => {
  it('writes through a temp file that is renamed over the target', () => {
    const file = join(dir, 'sub', 'f.json');
    writeFileAtomic(file, 'one');
    writeFileAtomic(file, 'two');
    expect(readFileSync(file, 'utf8')).toBe('two');
    expect(readdirSync(join(dir, 'sub'))).toEqual(['f.json']);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('keeps the old content when the rename fails, and removes the temp file', () => {
    const target = join(dir, 'target');
    mkdirSync(target); // a folder: renaming a file over it fails
    writeFileSync(join(target, 'keep'), 'x');
    expect(() => writeFileAtomic(target, 'new')).toThrow();
    expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('x');
    expect(existsSync(`${target}.${process.pid}.tmp`)).toBe(false);
  });

  it('has an async variant whose overlapping writes each use their own temp file', async () => {
    const file = join(dir, 'sub', 'f.snap');
    await Promise.all([writeFileAtomicAsync(file, 'one'), writeFileAtomicAsync(file, 'two')]);
    expect(['one', 'two']).toContain(readFileSync(file, 'utf8'));
    expect(readdirSync(join(dir, 'sub'))).toEqual(['f.snap']);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const target = join(dir, 'target');
    mkdirSync(target);
    await expect(writeFileAtomicAsync(target, 'new')).rejects.toThrow();
    expect(readdirSync(dir).sort()).toEqual(['sub', 'target']);
  });
});

describe('Persistence state', () => {
  it('reports a missing state file', () => {
    expect(makePersistence().persistence.load()).toEqual({ kind: 'missing' });
  });

  it('saves and loads the state with the retired IDs', () => {
    const state = sampleState();
    const { persistence } = makePersistence(() => state);
    persistence.saveNow();
    const saved = JSON.parse(readFileSync(persistence.statePath, 'utf8'));
    expect(saved.version).toBe(1);
    expect(saved.sessions[0]).not.toHaveProperty('status');
    expect(persistence.load()).toEqual({ kind: 'loaded', state });
    expect(state.retiredIds).toHaveLength(1);
    expect(state.sessions.map((s) => s.mode)).toEqual(['shell', 'exec']);
    expect(existsSync(`${persistence.statePath}.${process.pid}.tmp`)).toBe(false);
  });

  it('saves once for all changes of one turn, instead of a save that waits', async () => {
    const { persistence, getState } = makePersistence(sampleState, { debounceMs: 5 });
    const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    persistence.scheduleSave();
    for (let i = 0; i < 50; i++) persistence.saveSoon();
    expect(getState).not.toHaveBeenCalled();
    await turn();
    expect(getState).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getState).toHaveBeenCalledTimes(1);
    persistence.saveSoon();
    persistence.dispose();
    await turn();
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it('debounces saves: several changes in a row are written once', () => {
    vi.useFakeTimers();
    const { persistence, getState } = makePersistence(sampleState, { debounceMs: 200 });
    persistence.scheduleSave();
    persistence.scheduleSave();
    vi.advanceTimersByTime(100);
    persistence.scheduleSave();
    expect(getState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(getState).toHaveBeenCalledTimes(1);
    expect(existsSync(persistence.statePath)).toBe(true);
  });

  it('saveNow cancels a waiting save; dispose drops it', () => {
    vi.useFakeTimers();
    const { persistence, getState } = makePersistence();
    persistence.scheduleSave();
    persistence.saveNow();
    vi.advanceTimersByTime(1000);
    expect(getState).toHaveBeenCalledTimes(1);
    persistence.scheduleSave();
    persistence.dispose();
    vi.advanceTimersByTime(1000);
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it('copies a file with invalid JSON aside and reports it', () => {
    const now = new Date(2026, 11, 7, 15, 30, 12);
    const { persistence } = makePersistence(sampleState, { now: () => now });
    writeFileSync(persistence.statePath, '{"version": 1, "workspaces": [');
    const result = persistence.load();
    expect(result.kind).toBe('corrupt');
    if (result.kind !== 'corrupt') throw new Error('not corrupt');
    expect(result.copy).toBe(join(dir, 'state.json.corrupt-20261207-153012'));
    expect(readFileSync(result.copy, 'utf8')).toBe('{"version": 1, "workspaces": [');
    expect(result.reason).toMatch(/invalid JSON/);
    expect(result.historyCopy).toBeNull();
    // A second corrupt load in the same second gets its own copy.
    const again = persistence.load();
    expect(again.kind === 'corrupt' && again.copy).toBe(join(dir, 'state.json.corrupt-20261207-153012-2'));
  });

  it('moves the history of a corrupted state aside next to its copy', async () => {
    const now = new Date(2026, 11, 7, 15, 30, 12);
    const { persistence } = makePersistence(sampleState, { now: () => now });
    await persistence.saveSnapshot('s_aaaa', 'old output');
    writeFileSync(persistence.statePath, 'not json');
    const result = persistence.load();
    if (result.kind !== 'corrupt') throw new Error('not corrupt');
    expect(result.historyCopy).toBe(join(dir, 'history.corrupt-20261207-153012'));
    expect(readFileSync(join(result.historyCopy!, 's_aaaa.snap'), 'utf8')).toBe('old output');
    expect(existsSync(persistence.historyDir)).toBe(false);
  });

  it('treats a state with a wrong shape or inconsistent references as corrupt', () => {
    const { persistence } = makePersistence();
    persistence.saveNow();
    const good = JSON.parse(readFileSync(persistence.statePath, 'utf8'));
    const variants: unknown[] = [
      [],
      { ...good, version: 99 },
      { ...good, sessions: 'x' },
      { ...good, sessions: [{ ...good.sessions[0], mode: 'weird' }, good.sessions[1]] },
      { ...good, workspaces: [{ ...good.workspaces[0], sessions: [good.sessions[0].id] }] },
      { ...good, workspaces: [{ ...good.workspaces[0], sessions: [...good.workspaces[0].sessions, 's_none'] }] },
      // IDs are used in file names: only real ID shapes are accepted.
      { ...good, workspaces: [{ ...good.workspaces[0], id: '../x' }], sessions: good.sessions.map((s: object) => ({ ...s, workspace: '../x' })) },
      {
        ...good,
        workspaces: [{ ...good.workspaces[0], sessions: ['../../x', good.sessions[1].id] }],
        sessions: [{ ...good.sessions[0], id: '../../x' }, good.sessions[1]],
      },
      { ...good, retiredIds: ['../x'] },
      { ...good, sessions: [{ ...good.sessions[0], owner: '../x' }, good.sessions[1]] },
      // The Model's own rules: names, absolute cwds, session names unique per workspace.
      { ...good, workspaces: [{ ...good.workspaces[0], name: 'two\nlines' }] },
      { ...good, workspaces: [{ ...good.workspaces[0], name: 'ws_abcd' }] },
      { ...good, workspaces: [{ ...good.workspaces[0], cwd: 'relative' }] },
      { ...good, sessions: [{ ...good.sessions[0], name: '  ' }, good.sessions[1]] },
      { ...good, sessions: [{ ...good.sessions[0], cwd: 'relative/dir' }, good.sessions[1]] },
      { ...good, sessions: [good.sessions[0], { ...good.sessions[1], name: good.sessions[0].name }] },
      // The tree's fields: a parent must look like a session ID, folded must be a boolean.
      { ...good, sessions: [good.sessions[0], { ...good.sessions[1], parent: '../x' }] },
      { ...good, sessions: [good.sessions[0], { ...good.sessions[1], parent: 5 }] },
      { ...good, sessions: [{ ...good.sessions[0], folded: 'yes' }, good.sessions[1]] },
      // The restore fields: a line and an absolute folder, a Claude session UUID.
      { ...good, sessions: [{ ...good.sessions[0], restoreLine: 'claude' }, good.sessions[1]] },
      { ...good, sessions: [{ ...good.sessions[0], restoreLine: { line: '', cwd: '/w' } }, good.sessions[1]] },
      { ...good, sessions: [{ ...good.sessions[0], restoreLine: { line: 'claude', cwd: 'w' } }, good.sessions[1]] },
      { ...good, sessions: [{ ...good.sessions[0], claudeSession: 'nope' }, good.sessions[1]] },
      // The session's own shell: a non-empty string or null.
      { ...good, sessions: [{ ...good.sessions[0], shell: '' }, good.sessions[1]] },
      { ...good, sessions: [{ ...good.sessions[0], shell: ['/bin/zsh'] }, good.sessions[1]] },
      // Only a shell session has its own shell.
      { ...good, sessions: [good.sessions[0], { ...good.sessions[1], shell: 'cmd' }] },
    ];
    for (const variant of variants) {
      writeFileSync(persistence.statePath, JSON.stringify(variant));
      expect(persistence.load().kind).toBe('corrupt');
    }
  });

  it('loads a state.json written with the old Claude usage key, which it no longer keeps', () => {
    const state = sampleState();
    const { persistence } = makePersistence(() => state);
    persistence.saveNow();
    const saved = JSON.parse(readFileSync(persistence.statePath, 'utf8'));
    const usage = { fiveHour: { usedPercentage: 12, resetsAt: 5000 }, sevenDay: null, at: 1000 };
    writeFileSync(persistence.statePath, JSON.stringify({ ...saved, usage }));
    expect(persistence.load()).toEqual({ kind: 'loaded', state });
  });

  it('orders sessions by their workspaces and accepts a file without retiredIds', () => {
    const state = sampleState();
    const raw = { version: 1, workspaces: state.workspaces, sessions: [...state.sessions].reverse() };
    const parsed = parseSavedState(raw);
    expect(parsed.sessions.map((s) => s.id)).toEqual(state.sessions.map((s) => s.id));
    expect(parsed.retiredIds).toEqual([]);
  });
});

describe('Persistence session tree', () => {
  const saved = (id: string, workspace: string, extra: Record<string, unknown> = {}) => ({
    id, workspace, name: `n-${id}`, cwd: '/w', mode: 'shell', exec: null, owner: 'user', userInput: 'unlocked', state: 'running', exitCode: null, title: '', ...extra,
  });

  it('loads a 0.1.1 state.json (no parent, no folded) unchanged: top-level, unfolded, in its order', () => {
    const file = {
      version: 1,
      workspaces: [{ id: 'ws_aaaa', name: 'w', cwd: '/w', sessions: ['s_bbbb', 's_aaaa', 's_cccc'] }],
      sessions: [saved('s_aaaa', 'ws_aaaa', { owner: 's_bbbb', userInput: 'locked' }), saved('s_bbbb', 'ws_aaaa'), saved('s_cccc', 'ws_aaaa')],
      retiredIds: ['s_dddd'],
    };
    const state = parseSavedState(file);
    expect(state.workspaces[0]!.sessions).toEqual(['s_bbbb', 's_aaaa', 's_cccc']);
    expect(state.sessions.map((s) => [s.id, s.parent, s.folded, s.owner, s.shell])).toEqual([
      ['s_bbbb', null, false, 'user', null],
      ['s_aaaa', null, false, 's_bbbb', null],
      ['s_cccc', null, false, 'user', null],
    ]);
    const model = new Model({ defaultCwd: '/w' });
    model.load(state);
    expect(model.listSessions().map((s) => s.id)).toEqual(['s_bbbb', 's_aaaa', 's_cccc']);
  });

  it('drops a parent that is unknown, in another workspace or after the child, re-sorts into pre-order and unfolds a session without children', () => {
    const file = {
      version: 1,
      workspaces: [
        { id: 'ws_aaaa', name: 'w', cwd: '/w', sessions: ['s_aaaa', 's_bbbb', 's_a1a1', 's_cccc', 's_dddd', 's_eeee'] },
        { id: 'ws_bbbb', name: 'o', cwd: '/w', sessions: ['s_ffff'] },
      ],
      sessions: [
        saved('s_aaaa', 'ws_aaaa', { folded: true }),
        saved('s_bbbb', 'ws_aaaa', { folded: true }), // no children: unfolded
        saved('s_a1a1', 'ws_aaaa', { parent: 's_aaaa' }), // kept: moves up under s_aaaa
        saved('s_cccc', 'ws_aaaa', { parent: 's_zzzz' }), // unknown parent
        saved('s_dddd', 'ws_aaaa', { parent: 's_eeee' }), // parent after the child
        saved('s_eeee', 'ws_aaaa', { parent: 's_ffff' }), // parent in another workspace
        saved('s_ffff', 'ws_bbbb', { parent: null, folded: false }),
      ],
    };
    const state = parseSavedState(file);
    expect(state.workspaces[0]!.sessions).toEqual(['s_aaaa', 's_a1a1', 's_bbbb', 's_cccc', 's_dddd', 's_eeee']);
    expect(state.sessions.map((s) => [s.id, s.parent, s.folded])).toEqual([
      ['s_aaaa', null, true],
      ['s_a1a1', 's_aaaa', false],
      ['s_bbbb', null, false],
      ['s_cccc', null, false],
      ['s_dddd', null, false],
      ['s_eeee', null, false],
      ['s_ffff', null, false],
    ]);
  });

  it('saves parent, folded and the own shell and reads them back', () => {
    const model = new Model({ defaultCwd: '/home/u', now: () => 1 });
    const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
    const a = model.createSession({ workspace: ws.id });
    model.createSession({ workspace: ws.id, parent: a.id, shell: '/bin/bash --noprofile' });
    model.foldSession({ session: a.id, folded: true });
    const state = model.exportState();
    const { persistence } = makePersistence(() => state);
    persistence.saveNow();
    const raw = JSON.parse(readFileSync(persistence.statePath, 'utf8'));
    expect(raw.sessions.map((s: { parent: unknown; folded: unknown; shell: unknown }) => [s.parent, s.folded, s.shell])).toEqual([
      [null, true, null],
      [a.id, false, '/bin/bash --noprofile'],
    ]);
    expect(persistence.load()).toEqual({ kind: 'loaded', state });
  });
});

describe('Persistence splits', () => {
  const saved = (id: string, workspace: string) => ({
    id, workspace, name: `n-${id}`, cwd: '/w', mode: 'shell', exec: null, owner: 'user', userInput: 'unlocked', state: 'running', exitCode: null, title: '',
  });
  const file = (splits: unknown, extra: Record<string, unknown> = {}) => ({
    version: 1,
    workspaces: [
      { id: 'ws_aaaa', name: 'w', cwd: '/w', sessions: ['s_aaaa', 's_bbbb', 's_cccc', 's_dddd'], splits },
      { id: 'ws_bbbb', name: 'o', cwd: '/w', sessions: ['s_eeee'] },
    ],
    sessions: ['s_aaaa', 's_bbbb', 's_cccc', 's_dddd'].map((id) => saved(id, 'ws_aaaa')).concat(saved('s_eeee', 'ws_bbbb')),
    ...extra,
  });

  it('loads a 0.2.0 state.json (no splits) unchanged, with no splits', () => {
    const state = parseSavedState(file(undefined));
    expect(state.workspaces.map((w) => w.splits)).toEqual([[], []]);
    expect(state).not.toHaveProperty('retiredSplitIds');
    const model = new Model({ defaultCwd: '/w' });
    model.load(state);
    expect(model.listSessions().map((s) => [s.split, s.splitPlace])).toEqual(Array(5).fill([null, null]));
  });

  it('saves splits and the ended split IDs and reads them back', () => {
    const model = new Model({ defaultCwd: '/home/u', now: () => 1 });
    const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
    const a = model.createSession({ workspace: ws.id });
    const b = model.createSession({ workspace: ws.id, splitOf: a.id });
    const c = model.createSession({ workspace: ws.id, splitOf: b.id });
    model.resizeSplit({ split: b.split, sizes: [2, 1, 1] });
    const d = model.createSession({ workspace: ws.id });
    const e = model.createSession({ workspace: ws.id, splitOf: d.id });
    model.closeSession({ session: e.id });
    const state = model.exportState();
    const { persistence } = makePersistence(() => state);
    persistence.saveNow();
    const raw = JSON.parse(readFileSync(persistence.statePath, 'utf8'));
    expect(raw.workspaces[0].splits).toEqual([{ id: b.split, sessions: [a.id, b.id, c.id], sizes: [0.5, 0.25, 0.25] }]);
    expect(raw.retiredSplitIds).toEqual([e.split]);
    expect(persistence.load()).toEqual({ kind: 'loaded', state });
  });

  it('drops missing, foreign and repeated sessions from splits, and splits left with fewer than 2', () => {
    const state = parseSavedState(
      file([
        { id: 'sp_aaaa', sessions: ['s_aaaa', 's_zzzz', 's_bbbb', 's_aaaa'], sizes: [1, 1, 2, 1] }, // missing and repeated
        { id: 'sp_bbbb', sessions: ['s_bbbb', 's_cccc', 's_dddd'], sizes: [1, 1, 1] }, // s_bbbb is in sp_aaaa
        { id: 'sp_cccc', sessions: ['s_eeee', 's_cccc'], sizes: [1, 1] }, // s_eeee is foreign: one left
        { id: 'sp_aaaa', sessions: ['s_cccc', 's_dddd'], sizes: [1, 1] }, // a repeated split ID
      ]),
    );
    expect(state.workspaces[0]!.splits).toEqual([
      { id: 'sp_aaaa', sessions: ['s_aaaa', 's_bbbb'], sizes: [1 / 3, 2 / 3] },
      { id: 'sp_bbbb', sessions: ['s_cccc', 's_dddd'], sizes: [0.5, 0.5] },
    ]);
  });

  it('makes bad widths equal and drops splits of a wrong shape, never treating the file as corrupt', () => {
    const state = parseSavedState(
      file(
        [
          { id: 'sp_aaaa', sessions: ['s_aaaa', 's_bbbb'], sizes: [1, 0] }, // not above 0
          { id: 'sp_bbbb', sessions: ['s_cccc', 's_dddd'], sizes: [1] }, // wrong length
          'nonsense',
          { id: 'bad', sessions: ['s_aaaa', 's_bbbb'], sizes: [1, 1] }, // not an sp_ ID
          { id: 'sp_cccc', sessions: 's_aaaa', sizes: [1, 1] },
        ],
        { retiredSplitIds: ['sp_dddd', 's_aaaa', 7] },
      ),
    );
    expect(state.workspaces[0]!.splits).toEqual([
      { id: 'sp_aaaa', sessions: ['s_aaaa', 's_bbbb'], sizes: [0.5, 0.5] },
      { id: 'sp_bbbb', sessions: ['s_cccc', 's_dddd'], sizes: [0.5, 0.5] },
    ]);
    expect(state.retiredSplitIds).toEqual(['sp_dddd']);
    expect(parseSavedState(file('not an array')).workspaces[0]!.splits).toEqual([]);
  });

  it('reads which processes closed sessions had, and drops what makes no sense', () => {
    const runs = (closedRuns: unknown): unknown => parseSavedState(file([], { closedRuns })).closedRuns;
    expect(runs({ s_zzzz: 'digest', s_yyyy: 7, other: 'digest' })).toEqual({ s_zzzz: 'digest' });
    for (const nonsense of [{}, { s_yyyy: null }, ['digest'], 'digest', undefined]) expect(runs(nonsense)).toBeUndefined();
  });
});

describe('Persistence restore lines', () => {
  it('saves a restore line and a Claude session id and reads them back; a file without them has none', () => {
    const model = new Model({ defaultCwd: '/home/u', now: () => 1 });
    const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
    const a = model.createSession({ workspace: ws.id });
    const b = model.createSession({ workspace: ws.id });
    const id = '11111111-2222-4333-8444-555555555555';
    model.setRestoreLine(a.id, { line: 'claude --model opus "x"', cwd: '/w/p' });
    model.setClaudeSession(a.id, id);
    const state = model.exportState();
    const { persistence } = makePersistence(() => state);
    persistence.saveNow();
    const raw = JSON.parse(readFileSync(persistence.statePath, 'utf8'));
    expect(raw.sessions[0]).toMatchObject({ restoreLine: { line: 'claude --model opus "x"', cwd: '/w/p' }, claudeSession: id });
    expect(Object.keys(raw.sessions[1])).not.toContain('restoreLine');
    expect(Object.keys(raw.sessions[1])).not.toContain('claudeSession');
    const loaded = persistence.load();
    expect(loaded).toEqual({ kind: 'loaded', state });
    if (loaded.kind !== 'loaded') return;
    expect(loaded.state.sessions.find((s) => s.id === b.id)).not.toHaveProperty('restoreLine');
  });
});

describe('Persistence closed sessions', () => {
  /** A state with two entries: `a` closed with its helper `a1` from the window, then `b` by an agent. */
  function closedState() {
    const model = new Model({ defaultCwd: '/home/u', now: () => 7 });
    const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
    const a = model.createSession({ workspace: ws.id, name: 'a' }).id;
    const a1 = model.createSession({ workspace: ws.id, name: 'a1', parent: a }).id;
    const b = model.createSession({ workspace: ws.id, name: 'b' }).id;
    const live = model.createSession({ workspace: ws.id, name: 'live' }).id;
    model.setRestoreLine(b, { line: 'claude', cwd: '/w' });
    model.setClaudeSession(b, '11111111-2222-4333-8444-555555555555');
    model.closeSession({ session: a, withHelpers: true }, 'window');
    model.closeSession({ session: b });
    return { state: model.exportState(), ws: ws.id, a, a1, b, live };
  }

  it('saves the list and reads it back; a file without it loads with an empty list', () => {
    const { state, a, a1, b, live } = closedState();
    const { persistence } = makePersistence(() => state);
    persistence.saveNow();
    const raw = JSON.parse(readFileSync(persistence.statePath, 'utf8'));
    expect(raw.closed.map((e: { by: string; sessions: { id: string }[] }) => [e.by, e.sessions.map((s) => s.id)])).toEqual([
      ['agent', [b]],
      ['window', [a, a1]],
    ]);
    expect(raw.closed[0].sessions[0]).toMatchObject({ restoreLine: { line: 'claude', cwd: '/w' }, prev: null, next: live, movedChildren: [] });
    expect(persistence.load()).toEqual({ kind: 'loaded', state });
    const { closed: _closed, ...without } = raw;
    const parsed = parseSavedState(without);
    expect(parsed).not.toHaveProperty('closed');
    expect(parsed.retiredIds).toEqual(state.retiredIds);
  });

  it('drops an invalid entry without making the file corrupt', () => {
    const { state, ws, a, b, live } = closedState();
    const [agent, window] = state.closed!;
    const top = window!.sessions[0]!;
    const inner = window!.sessions[1]!;
    const bad: unknown[] = [
      'x',
      { ...agent, by: 'someone' },
      { ...agent, at: 'now' },
      { ...agent, sessions: [] },
      { ...agent, sessions: 'x' },
      { ...agent, sessions: [{ ...agent!.sessions[0], mode: 'weird' }] },
      { ...agent, sessions: [{ ...agent!.sessions[0], prev: '../x' }] },
      { ...agent, sessions: [{ ...agent!.sessions[0], movedChildren: ['../x'] }] },
      { ...agent, sessions: [{ ...agent!.sessions[0], workspace: 'ws_zzzz' }] },
      // A live ID, or one listed twice.
      { ...agent, sessions: [{ ...agent!.sessions[0], id: live }] },
      { ...agent, sessions: [{ ...agent!.sessions[0], id: a }] },
      // An inner session whose parent is not in its entry, a top whose parent is.
      { ...window, sessions: [top, { ...inner, parent: b }] },
      { ...window, sessions: [{ ...top, parent: inner.id }, inner] },
      { ...window, sessions: [top, { ...inner, workspace: 'ws_zzzz' }] },
      { ...agent, sessions: [{ ...agent!.sessions[0], shell: '' }] },
    ];
    const raw = { version: 1, ...state, closed: [window, ...bad] };
    const parsed = parseSavedState(raw);
    expect(parsed.closed).toEqual([window]);
    expect(parsed.workspaces.map((w) => w.id)).toEqual([ws]);
    // Not an array: an empty list.
    expect(parseSavedState({ version: 1, ...state, closed: { x: 1 } })).not.toHaveProperty('closed');
  });

  it('reads a closed session without a shell as following the setting, and trims an own shell', () => {
    const { state, b } = closedState();
    const [agent, window] = state.closed!;
    const { shell: _shell, ...withoutShell } = agent!.sessions[0]!;
    const own = { ...window!.sessions[0]!, shell: ' cmd ' };
    const parsed = parseSavedState({
      version: 1,
      ...state,
      closed: [{ ...agent, sessions: [withoutShell] }, { ...window, sessions: [own, window!.sessions[1]] }],
    });
    expect(parsed.closed!.map((e) => e.sessions.map((s) => s.shell))).toEqual([[null], ['cmd', null]]);
    expect(parsed.closed![0]!.sessions[0]!.id).toBe(b);
  });

  it('puts inner sessions in tree order and removes repeated movedChildren', () => {
    const { state, b, live } = closedState();
    const agent = state.closed![0]!;
    const top = agent.sessions[0]!;
    const inner = (id: string, parent: string) => ({ ...top, id, name: id.slice(2), parent, prev: null, next: null, movedChildren: [] });
    const entry = {
      ...agent,
      sessions: [{ ...top, movedChildren: [live, live] }, inner('s_c001', b), inner('s_c002', b), inner('s_c011', 's_c001')],
    };
    const parsed = parseSavedState({ version: 1, ...state, closed: [entry] });
    expect(parsed.closed!.map((e) => e.sessions.map((s) => s.id))).toEqual([[b, 's_c001', 's_c011', 's_c002']]);
    expect(parsed.closed![0]!.sessions[0]!.movedChildren).toEqual([live]);
  });

  it('keeps the newest entries of each kind and retires listed IDs', () => {
    const { state, a, a1 } = closedState();
    const window = state.closed![1]!;
    const entries = [];
    for (let i = 0; i < 22; i++) {
      const id = `s_x${String(i).padStart(3, '0')}`;
      entries.push({ by: 'agent', at: i, sessions: [{ ...state.closed![0]!.sessions[0]!, id }] });
    }
    const raw = {
      version: 1,
      ...state,
      retiredIds: [],
      closed: [{ ...window, sessions: [window.sessions[0], { ...window.sessions[1], prev: undefined, movedChildren: undefined }] }, ...entries],
    };
    const parsed = parseSavedState(raw);
    expect(parsed.closed!.map((e) => e.by)).toEqual(['window', ...Array(20).fill('agent')]);
    expect(parsed.closed![0]!.sessions.map((s) => s.id)).toEqual([a, a1]);
    expect(parsed.closed![0]!.sessions[1]).toMatchObject({ prev: null, next: null, movedChildren: [] });
    expect(parsed.retiredIds).toEqual(expect.arrayContaining([a, a1, 's_x000', 's_x019']));
    expect(parsed.retiredIds).not.toContain('s_x020');
  });
});

describe('Persistence history snapshots', () => {
  it('saves, loads, deletes and prunes snapshots', async () => {
    const { persistence } = makePersistence();
    expect(persistence.loadSnapshot('s_aaaa')).toBeNull();
    await persistence.saveSnapshot('s_aaaa', 'hello\r\n');
    await persistence.saveSnapshot('s_bbbb', 'bye');
    writeFileSync(join(persistence.historyDir, 's_cccc.snap.123.tmp'), 'leftover');
    writeFileSync(join(persistence.historyDir, 's_aaaa.snap.123-4.tmp'), 'leftover');
    expect(persistence.loadSnapshot('s_aaaa')).toBe('hello\r\n');
    expect(persistence.snapshotPath('s_aaaa')).toBe(join(dir, 'history', 's_aaaa.snap'));
    persistence.pruneSnapshots(['s_aaaa']);
    expect(readdirSync(persistence.historyDir)).toEqual(['s_aaaa.snap']);
    persistence.deleteSnapshot('s_aaaa');
    persistence.deleteSnapshot('s_missing');
    expect(readdirSync(persistence.historyDir)).toEqual([]);
  });
});

describe('fileTimestamp', () => {
  it('formats local time as YYYYMMDD-HHmmss', () => {
    expect(fileTimestamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('20260102-030405');
  });
});
