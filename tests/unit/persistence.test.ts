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
    ];
    for (const variant of variants) {
      writeFileSync(persistence.statePath, JSON.stringify(variant));
      expect(persistence.load().kind).toBe('corrupt');
    }
  });

  it('saves and loads the Claude usage; an unusable one is dropped without failing the state', () => {
    const usage = { fiveHour: { usedPercentage: 12, resetsAt: 5000 }, sevenDay: null, at: 1000 };
    const state = { ...sampleState(), usage };
    const { persistence } = makePersistence(() => state);
    persistence.saveNow();
    expect(persistence.load()).toEqual({ kind: 'loaded', state });

    const saved = JSON.parse(readFileSync(persistence.statePath, 'utf8'));
    writeFileSync(persistence.statePath, JSON.stringify({ ...saved, usage: { fiveHour: 'x', sevenDay: { usedPercentage: 1, resetsAt: 9 }, at: 3 } }));
    expect(persistence.load()).toMatchObject({ kind: 'loaded', state: { usage: { fiveHour: null, sevenDay: { usedPercentage: 1, resetsAt: 9 }, at: 3 } } });
    writeFileSync(persistence.statePath, JSON.stringify({ ...saved, usage: 'broken' }));
    const loaded = persistence.load();
    expect(loaded.kind).toBe('loaded');
    expect(loaded.kind === 'loaded' && loaded.state).not.toHaveProperty('usage');
  });

  it('orders sessions by their workspaces and accepts a file without retiredIds', () => {
    const state = sampleState();
    const raw = { version: 1, workspaces: state.workspaces, sessions: [...state.sessions].reverse() };
    const parsed = parseSavedState(raw);
    expect(parsed.sessions.map((s) => s.id)).toEqual(state.sessions.map((s) => s.id));
    expect(parsed.retiredIds).toEqual([]);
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
