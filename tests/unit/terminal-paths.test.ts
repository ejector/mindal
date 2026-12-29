import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, promises as fsp, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findTerminalPath,
  gitRoot,
  networkHostOf,
  terminalPathCandidates,
  terminalPathContext,
  windowsDrivePath,
  type TerminalPathContext,
} from '../../src/core/terminal-paths';

const posix = (extra: Partial<TerminalPathContext> = {}): TerminalPathContext => ({
  platform: 'darwin',
  home: '/home/me',
  hostname: 'mac.local',
  folders: ['/work/repo/src', '/work/repo', '/work'],
  networkHost: null,
  wsl: false,
  ...extra,
});
const windows = (extra: Partial<TerminalPathContext> = {}): TerminalPathContext =>
  posix({ platform: 'win32', home: 'C:\\Users\\me', hostname: 'PC', folders: ['C:/work/repo/src', 'C:\\work\\repo'], ...extra });

describe('terminalPathCandidates', () => {
  it('POSIX: absolute, home and relative paths, the folders in order', () => {
    expect(terminalPathCandidates('/etc/../etc/hosts', posix())).toEqual(['/etc/hosts']);
    expect(terminalPathCandidates('//server/x', posix())).toEqual(['/server/x']);
    expect(terminalPathCandidates('~/a.md', posix())).toEqual(['/home/me/a.md']);
    expect(terminalPathCandidates('a.ts', posix())).toEqual(['/work/repo/src/a.ts', '/work/repo/a.ts', '/work/a.ts']);
    expect(terminalPathCandidates('../a.ts', posix({ folders: ['/work/repo/src', '/work/repo/src'] }))).toEqual(['/work/repo/a.ts']);
    expect(terminalPathCandidates('C:\\a.ts', posix({ folders: ['/w'] }))).toEqual(['/w/C:\\a.ts']);
  });

  it('names nothing for empty, dots-only, overlong texts and ones with NUL', () => {
    for (const text of ['', '/', '//', '..', '../..', '\\', 'a\0b', 'a'.repeat(5000)]) {
      expect(terminalPathCandidates(text, posix())).toEqual([]);
      expect(terminalPathCandidates(text, windows())).toEqual([]);
    }
  });

  it('file: URLs of this machine only', () => {
    for (const host of ['', 'localhost', 'mac.local', 'MAC']) {
      expect(terminalPathCandidates(`file://${host}/x/my%20a.md`, posix())).toEqual(['/x/my a.md']);
    }
    expect(terminalPathCandidates('file:/x/a.md', posix())).toEqual(['/x/a.md']);
    expect(terminalPathCandidates('file:///x/a.html?q#top', posix())).toEqual(['/x/a.html?q#top', '/x/a.html']);
    expect(terminalPathCandidates('file:///x/100%.md', posix())).toEqual(['/x/100%.md']);
    expect(terminalPathCandidates('file://other/etc/hosts', posix())).toEqual([]);
  });

  it('Windows: drives, home and relative paths', () => {
    expect(terminalPathCandidates('C:/a/b.ts', windows())).toEqual(['C:\\a\\b.ts']);
    expect(terminalPathCandidates('d:\\a\\..\\b.ts', windows())).toEqual(['d:\\b.ts']);
    expect(terminalPathCandidates('~/a.md', windows())).toEqual(['C:\\Users\\me\\a.md']);
    expect(terminalPathCandidates('~\\a.md', windows())).toEqual(['C:\\Users\\me\\a.md']);
    expect(terminalPathCandidates('src/a.ts', windows())).toEqual(['C:\\work\\repo\\src\\src\\a.ts', 'C:\\work\\repo\\src\\a.ts']);
    expect(terminalPathCandidates('file:///C:/a/my%20b.ts', windows())).toEqual(['C:\\a\\my b.ts']);
  });

  it('Windows: the drives of Git Bash, WSL and Cygwin; no other POSIX path', () => {
    expect(terminalPathCandidates('/c/a/b.ts', windows())).toEqual(['C:\\a\\b.ts']);
    expect(terminalPathCandidates('/mnt/c/a/b.ts', windows({ wsl: true }))).toEqual(['C:\\a\\b.ts']);
    expect(terminalPathCandidates('/cygdrive/d/a.ts', windows())).toEqual(['D:\\a.ts']);
    expect(terminalPathCandidates('file://PC/mnt/c/a.ts', windows())).toEqual(['C:\\a.ts']);
    for (const text of ['/usr/bin/env', '/home/u/a.ts', '/mnt/wsl/a', 'file:///home/u/a.ts']) {
      expect(terminalPathCandidates(text, windows()), text).toEqual([]);
    }
    expect(terminalPathCandidates('~/a.md', windows({ wsl: true }))).toEqual([]);
    expect(terminalPathCandidates('a.md', windows({ wsl: true, folders: ['C:/w'] }))).toEqual(['C:\\w\\a.md']);
  });

  it('Windows: no path relative to a drive, no device, no stream', () => {
    for (const text of ['C:a.ts', '/C:a.ts', '\\a.ts', '\\\\?\\C:\\a.ts', '\\\\.\\pipe\\x', '//./C:/a.ts', '\\??\\C:\\a.ts', 'NUL', 'a/con', 'C:\\a\\com1.txt', 'a.ts:stream', 'C:\\a.ts::$DATA']) {
      expect(terminalPathCandidates(text, windows()), text).toEqual([]);
    }
    expect(terminalPathCandidates('C:\\console\\nullable.ts', windows())).toEqual(['C:\\console\\nullable.ts']);
  });

  const NETWORK = [
    '\\\\server\\share\\a.md',
    '//server/share/a.md',
    '/\\server/share/a.md',
    '\\/server\\share\\a.md',
    '\\\\?\\UNC\\server\\share\\a.md',
    '//?/unc/server/share/a.md',
    '\\\\.\\UNC\\server\\share\\a.md',
    '\\\\SERVER\\share\\a.md',
    'file://server/share/a.md',
    'file:////server/share/a.md',
    'file:///%5C%5Cserver/share/a.md',
    'file://localhost//server/share/a.md',
  ];

  it('Windows: a network path only on the server of the workspace folder', () => {
    for (const text of NETWORK) {
      expect(terminalPathCandidates(text, windows()), text).toEqual([]);
      expect(terminalPathCandidates(text, windows({ networkHost: 'other' })), text).toEqual([]);
    }
    const onServer = windows({ networkHost: 'server' });
    expect(terminalPathCandidates('\\\\server\\share\\a.md', onServer)).toEqual(['\\\\server\\share\\a.md']);
    expect(terminalPathCandidates('//SERVER/share/a.md', onServer)).toEqual(['\\\\SERVER\\share\\a.md']);
    expect(terminalPathCandidates('file://server/share/a.md', onServer)).toEqual(['\\\\server\\share\\a.md']);
    expect(terminalPathCandidates('\\\\?\\UNC\\server\\share\\a.md', onServer)).toEqual(['\\\\?\\UNC\\server\\share\\a.md']);
    expect(terminalPathCandidates('\\\\?\\UNC\\server\\..\\evil\\share\\a.md', onServer)).toEqual([]);
    expect(terminalPathCandidates('\\\\server@SSL\\share\\a.md', onServer)).toEqual([]);
  });

  it('Windows: a folder on another server gives no path', () => {
    const folders = ['//evil/share', '\\\\?\\UNC\\server\\..\\evil\\share', '\\\\server\\share\\repo', 'C:\\work'];
    expect(terminalPathCandidates('a.md', windows({ folders, networkHost: 'server' }))).toEqual(['\\\\server\\share\\repo\\a.md', 'C:\\work\\a.md']);
    expect(terminalPathCandidates('a.md', windows({ folders }))).toEqual(['C:\\work\\a.md']);
  });
});

describe('windowsDrivePath and networkHostOf', () => {
  it('map the drives', () => {
    expect(windowsDrivePath('/c/x')).toBe('C:/x');
    expect(windowsDrivePath('/mnt/d')).toBe('D:/');
    expect(windowsDrivePath('/C:/x')).toBe('C:/x');
    expect(windowsDrivePath('/usr/bin')).toBeNull();
    expect(windowsDrivePath('c/x')).toBeNull();
  });

  it('name the server', () => {
    expect(networkHostOf('\\\\Server\\share')).toBe('server');
    expect(networkHostOf('//?/UNC/Server/share')).toBe('server');
    expect(networkHostOf('\\\\?\\C:\\x')).toBe('');
    expect(networkHostOf('C:\\x')).toBeNull();
    expect(networkHostOf('\\x')).toBeNull();
  });
});

describe('looking paths up', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-paths-')));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });
  const write = (file: string): string => {
    const path = join(root, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'x');
    return path;
  };
  const context = (cwd: string | null, workspaceFolder = join(root, 'work')): Promise<TerminalPathContext> =>
    terminalPathContext({ platform: process.platform, home: join(root, 'home'), hostname: 'here', cwd, workspaceFolder, wsl: false });

  it('gitRoot: the nearest folder with .git, a folder or a work tree file', async () => {
    mkdirSync(join(root, 'repo/.git'), { recursive: true });
    mkdirSync(join(root, 'repo/tree/src'), { recursive: true });
    expect(await gitRoot(join(root, 'repo/tree/src'))).toBe(join(root, 'repo'));
    expect(await gitRoot(join(root, 'repo'))).toBe(join(root, 'repo'));
    write('repo/tree/.git');
    expect(await gitRoot(join(root, 'repo/tree/src'))).toBe(join(root, 'repo/tree'));
    expect(await gitRoot(join(root, 'repo/missing/folder'))).toBe(join(root, 'repo'));
  });

  it('the current folder, then the git root, then the workspace folder', async () => {
    mkdirSync(join(root, 'repo/.git'), { recursive: true });
    mkdirSync(join(root, 'repo/src'), { recursive: true });
    const inWorkspace = write('work/a.ts');
    const paths = await context(join(root, 'repo/src'));
    expect(paths.folders).toEqual([join(root, 'repo/src'), join(root, 'repo'), join(root, 'work')]);
    expect(await findTerminalPath('a.ts', paths)).toEqual({ path: inWorkspace, kind: 'file' });
    const inRoot = write('repo/a.ts');
    expect(await findTerminalPath('a.ts', paths)).toEqual({ path: inRoot, kind: 'file' });
    const inCwd = write('repo/src/a.ts');
    expect(await findTerminalPath('a.ts', paths)).toEqual({ path: inCwd, kind: 'file' });
    expect(await findTerminalPath('src/a.ts', paths)).toEqual({ path: inCwd, kind: 'file' });
  });

  it('files, folders, links and missing paths', async () => {
    const file = write('work/docs/a.md');
    const home = write('home/n.md');
    const paths = await context(null);
    expect(paths.folders).toEqual([join(root, 'work')]);
    expect(await findTerminalPath(file, paths)).toEqual({ path: file, kind: 'file' });
    expect(await findTerminalPath('~/n.md', paths)).toEqual({ path: home, kind: 'file' });
    expect(await findTerminalPath('docs/', paths)).toEqual({ path: join(root, 'work/docs'), kind: 'folder' });
    expect(await findTerminalPath('docs', paths)).toEqual({ path: join(root, 'work/docs'), kind: 'folder' });
    expect(await findTerminalPath('docs/b.md', paths)).toBeNull();
    if (process.platform === 'win32') return;
    symlinkSync(file, join(root, 'work/link.md'));
    symlinkSync(join(root, 'nowhere'), join(root, 'work/broken.md'));
    expect(await findTerminalPath('link.md', paths)).toEqual({ path: join(root, 'work/link.md'), kind: 'file' });
    expect(await findTerminalPath('broken.md', paths)).toBeNull();
    expect(await findTerminalPath('docs/a.md/', paths)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('a FIFO or a device is no file', async () => {
    mkdirSync(join(root, 'work'));
    execFileSync('mkfifo', [join(root, 'work/pipe')]);
    const paths = await context(null);
    expect(await findTerminalPath('pipe', paths)).toBeNull();
    expect(await findTerminalPath('/dev/null', paths)).toBeNull();
  });

  it('Windows: a current folder on another server causes no file system call', async () => {
    const stat = vi.spyOn(fsp, 'stat').mockRejectedValue(new Error('missing'));
    const session = { platform: 'win32' as const, home: 'C:\\Users\\me', hostname: 'PC', wsl: false };
    for (const cwd of ['//evil/share/x', '\\\\?\\UNC\\evil\\share', '\\\\?\\UNC\\server\\..\\evil\\share', '\\\\.\\pipe\\x']) {
      for (const workspaceFolder of ['C:\\work', '\\\\server\\share\\work']) {
        const paths = await terminalPathContext({ ...session, cwd, workspaceFolder });
        expect(paths.folders).toEqual([workspaceFolder]);
      }
    }
    expect(stat).not.toHaveBeenCalled();
    const paths = await terminalPathContext({ ...session, cwd: '//evil/share/x', workspaceFolder: 'C:\\work' });
    expect(await findTerminalPath('a.md', paths)).toBeNull();
    expect(await findTerminalPath('//evil/share/a.md', paths)).toBeNull();
    expect(stat.mock.calls).toEqual([['C:\\work\\a.md']]);
    // The same server is asked.
    stat.mockClear();
    const same = await terminalPathContext({ ...session, cwd: '//Server/share/x', workspaceFolder: '\\\\server\\share\\work' });
    expect(same).toMatchObject({ networkHost: 'server', folders: ['//Server/share/x', '\\\\server\\share\\work'] });
    expect(stat).toHaveBeenCalled();
  });
});
