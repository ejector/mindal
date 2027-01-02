// Where a conversation found by the search opens: the choice of the workspace, and the lookup of
// the folders' real paths.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FolderPaths, workspaceFor } from '../../src/main/claude-workspace';

const HOME = { id: 'ws_home', cwd: '/Users/me' };
const APP = { id: 'ws_app', cwd: '/Users/me/app' };
const SUB = { id: 'ws_sub', cwd: '/Users/me/app/sub/' };
const OTHER = { id: 'ws_other', cwd: '/srv/other' };

describe('workspaceFor', () => {
  const choose = (folder: string | null, workspaces: { id: string; cwd: string }[], selected: string | null = null) => workspaceFor(folder, workspaces, selected, 'linux');

  it('the workspace of the same folder', () => {
    expect(choose('/Users/me/app', [HOME, APP, SUB, OTHER], OTHER.id)).toBe(APP.id);
    expect(choose('/Users/me/app/sub', [HOME, APP, SUB, OTHER], OTHER.id)).toBe(SUB.id);
  });

  it('the closest parent, in any order', () => {
    expect(choose('/Users/me/app/.claude/worktrees/x', [HOME, APP, SUB], HOME.id)).toBe(APP.id);
    expect(choose('/Users/me/app/.claude/worktrees/x', [SUB, APP, HOME], HOME.id)).toBe(APP.id);
    expect(choose('/Users/me/notes', [OTHER, { id: 'ws_root', cwd: '/' }], OTHER.id)).toBe('ws_root');
  });

  it('a sibling whose name begins the same, or a folder inside, is no parent', () => {
    expect(choose('/Users/me/app-2', [APP, OTHER], OTHER.id)).toBe(OTHER.id);
    expect(choose('/Users/me/app', [SUB, OTHER], OTHER.id)).toBe(OTHER.id);
  });

  it('several workspaces of one folder: the selected one, then the first', () => {
    const second = { id: 'ws_app2', cwd: '/Users/me/app/' };
    expect(choose('/Users/me/app/x', [APP, second], second.id)).toBe(second.id);
    expect(choose('/Users/me/app/x', [APP, second], APP.id)).toBe(APP.id);
    expect(choose('/Users/me/app/x', [HOME, APP, second], HOME.id)).toBe(APP.id);
  });

  it('without one, or with an unknown folder: the selected workspace, else none', () => {
    expect(choose('/elsewhere', [APP, OTHER], OTHER.id)).toBe(OTHER.id);
    expect(choose(null, [APP, OTHER], OTHER.id)).toBe(OTHER.id);
    expect(choose('/elsewhere', [APP, OTHER])).toBeNull();
    // Closed meanwhile.
    expect(choose('/elsewhere', [APP], 'ws_gone')).toBeNull();
    expect(choose('/elsewhere', [])).toBeNull();
  });

  it('a workspace listed under two paths of its folder is found by either', () => {
    const linked = [{ id: 'ws_link', cwd: '/real/app' }, { id: 'ws_link', cwd: '/link/app' }, OTHER];
    expect(choose('/real/app/x', linked, OTHER.id)).toBe('ws_link');
    expect(choose('/link/app/gone', linked, OTHER.id)).toBe('ws_link');
  });

  it('Windows paths: letter case and the kind of slash do not matter, drives and shares do', () => {
    const windows = (folder: string, cwds: string[]) => workspaceFor(folder, cwds.map((cwd, i) => ({ id: `ws_${i}`, cwd })), null, 'win32');
    expect(windows('C:\\Users\\Me\\App\\sub', ['C:\\', 'c:/users/me/app/'])).toBe('ws_1');
    expect(windows('D:\\Users\\Me', ['C:\\Users\\Me'])).toBeNull();
    expect(windows('C:\\Users\\Me\\App-2', ['C:\\Users\\Me\\App'])).toBeNull();
    expect(windows('\\\\server\\share\\app', ['\\\\server\\other', '\\\\Server\\share'])).toBe('ws_1');
    // Elsewhere letter case counts.
    expect(choose('/Users/me/APP/x', [APP])).toBeNull();
  });
});

describe('FolderPaths', () => {
  it('real paths through links; null for a missing folder and for a file', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-cw-')));
    try {
      const real = join(root, 'real');
      const link = join(root, 'link');
      const file = join(root, 'file');
      mkdirSync(real);
      symlinkSync(real, link, 'junction');
      writeFileSync(file, '');
      const missing = join(root, 'missing');
      expect(await new FolderPaths(10_000).resolve([link, missing, file, real])).toEqual(new Map([[link, real], [missing, null], [file, null], [real, real]]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a folder that does not answer holds nothing up, and is asked once until it does', async () => {
    const asked: string[] = [];
    let answer!: (path: string) => void;
    const paths = new FolderPaths(20, (folder) => {
      asked.push(folder);
      return folder === '/dead' ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(folder);
    });
    // The folders after it are not looked up: they would only hold more of Node's threads.
    expect(await paths.resolve(['/a', '/dead', '/b'])).toEqual(new Map([['/a', '/a']]));
    expect(await paths.resolve(['/dead', '/b'])).toEqual(new Map());
    expect(asked).toEqual(['/a', '/dead']);
    const again = paths.resolve(['/dead', '/b']);
    answer('/real');
    expect(await again).toEqual(new Map([['/dead', '/real'], ['/b', '/b']]));
    expect(asked).toEqual(['/a', '/dead', '/b']);
  });

  it('one lookup at a time for all calls: none starts while another folder does not answer', async () => {
    const asked: string[] = [];
    let answer!: (path: string) => void;
    const paths = new FolderPaths(20, (folder) => {
      asked.push(folder);
      return folder === '/dead' ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(folder);
    });
    expect(await paths.resolve(['/dead'])).toEqual(new Map());
    expect(await Promise.all([paths.resolve(['/dead-2']), paths.resolve(['/dead-3'])])).toEqual([new Map(), new Map()]);
    expect(asked).toEqual(['/dead']);
    // Once it answers, a call that waits goes on with its own folder.
    const next = paths.resolve(['/dead-2']);
    answer('/dead');
    expect(await next).toEqual(new Map([['/dead-2', '/dead-2']]));
    expect(asked).toEqual(['/dead', '/dead-2']);
  });
});
