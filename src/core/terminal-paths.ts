// The files that a path printed in a terminal may name (docs/plans/2026-12-29-clickable-paths.md):
// which absolute paths to try, in order (`terminalPathCandidates`, pure), and the first that exists
// (`findTerminalPath`). Plain Node.
//
// On Windows looking a network path up sends the user's credentials to its server, and a program
// can print any server's name, also as the session's current folder: only the server that the
// workspace's folder is on is ever asked.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { MAX_PATH_LENGTH, type PathKind } from './terminal-links';

export interface TerminalPathContext {
  platform: NodeJS.Platform;
  /** The user's home folder, for `~/…`. */
  home: string;
  /** This machine's name, for `file://<host>/…`. */
  hostname: string;
  /** The folders a relative path is looked up in, in order: current folder, git root, workspace's folder. */
  folders: string[];
  /** The server of the workspace's folder (Windows), or null: the only one a path may be on. */
  networkHost: string | null;
  /** The session's shell runs in WSL: its `~` is not `home`. */
  wsl: boolean;
}

/**
 * The Windows path of a POSIX-looking one: `/C:/x`, Git Bash's (MSYS) `/c/x`, WSL's `/mnt/c/x` and
 * Cygwin's `/cygdrive/c/x` → `C:/x`; null for any other.
 */
export function windowsDrivePath(posixPath: string): string | null {
  if (/^\/[A-Za-z]:/.test(posixPath)) return posixPath.slice(1);
  const drive = /^(?:\/mnt|\/cygdrive)?\/([A-Za-z])(?:\/(.*))?$/.exec(posixPath);
  return drive ? `${drive[1]!.toUpperCase()}:/${drive[2] ?? ''}` : null;
}

/**
 * The server of a Windows network path in any spelling (`\\server\…`, `//server/…`,
 * `\\?\UNC\server\…`), lower-case; `''` for a device path (`\\?\C:\…`, `\\.\pipe\…`); null for a
 * path that is neither.
 */
export function networkHostOf(windowsPath: string): string | null {
  if (!/^[\\/]{2}/.test(windowsPath)) return null;
  // Normalized first: `\\?\UNC\a\..\b\share` is on `b`.
  const parts = path.win32.normalize(windowsPath).split('\\').filter((part) => part !== '');
  if (parts.includes('..')) return '';
  const device = parts[0] === '?' || parts[0] === '.';
  if (device && parts[1]?.toLowerCase() !== 'unc') return '';
  return (device ? parts[2] : parts[0])?.toLowerCase() ?? '';
}

/** Whether Windows may be asked about `file`: on a drive, or on the workspace folder's server. */
function isReachable(file: string, networkHost: string | null): boolean {
  const host = networkHostOf(file);
  if (host !== null) return host !== '' && host === networkHost?.toLowerCase();
  return /^[A-Za-z]:[\\/]/.test(file);
}

/** Names that Windows gives to devices, in any folder and with any extension. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:[ .:].*)?$/i;

/** `file:///x`, `file:/x`, `file://host/x`: the host (`''` for none) and the path as written. */
function parseFileUrl(text: string): { host: string; path: string } | null {
  const match = /^file:(?:\/\/([^/\\]*))?(\/.*)$/is.exec(text);
  return match ? { host: match[1] ?? '', path: match[2]! } : null;
}

function isThisMachine(host: string, hostname: string): boolean {
  const name = host.toLowerCase();
  const own = hostname.toLowerCase();
  return name === '' || name === 'localhost' || name === own || (own !== '' && name.split('.')[0] === own.split('.')[0]);
}

function decoded(urlPath: string): string {
  try {
    return decodeURIComponent(urlPath);
  } catch {
    return urlPath;
  }
}

/** A `file:` URL's paths: as written, then without a query or a fragment. */
function fileUrlPaths(urlPath: string): string[] {
  return [decoded(urlPath), decoded(urlPath.replace(/[?#].*$/s, ''))];
}

/**
 * The absolute paths that `text` (a path as a terminal shows it, without its position) may name, in
 * the order to try them; empty when it names nothing on this machine. Reads nothing.
 */
export function terminalPathCandidates(text: string, context: TerminalPathContext): string[] {
  if (text === '' || text.length > MAX_PATH_LENGTH || text.includes('\0') || /^[./\\]+$/.test(text)) return [];
  const files = context.platform === 'win32' ? windowsCandidates(text, context) : posixCandidates(text, context);
  return [...new Set(files)];
}

function posixCandidates(text: string, { home, hostname, folders }: TerminalPathContext): string[] {
  const p = path.posix;
  const url = parseFileUrl(text);
  if (url) return isThisMachine(url.host, hostname) ? fileUrlPaths(url.path).map((file) => p.normalize(file)) : [];
  if (text.startsWith('/')) return [p.normalize(text)];
  if (text.startsWith('~/')) return [p.join(home, text.slice(2))];
  return folders.filter((folder) => p.isAbsolute(folder)).map((folder) => p.join(folder, text));
}

function windowsCandidates(text: string, context: TerminalPathContext): string[] {
  const { home, hostname, folders, networkHost, wsl } = context;
  const p = path.win32;
  /** A path from a root: a drive's, a network one, or a POSIX-looking one of a drive. */
  const rooted = (file: string): string | null => (/^\/(?!\/)/.test(file) ? windowsDrivePath(file) : file);
  const url = parseFileUrl(text);
  let files: (string | null)[];
  if (url) {
    // On Windows a URL's host is a server: `file://server/share/x` is `\\server\share\x`.
    const local = isThisMachine(url.host, hostname);
    files = fileUrlPaths(url.path).map((file) => (local ? rooted(file) : `//${url.host}${file}`));
  } else if (/^~[\\/]/.test(text)) files = wsl ? [] : [p.join(home, text.slice(2))];
  else if (/^(?:[\\/]|[A-Za-z]:)/.test(text)) files = [rooted(text)];
  else files = folders.filter((folder) => isReachable(folder, networkHost)).map((folder) => p.join(folder, text));
  return files
    .filter((file) => file !== null)
    .map((file) => p.normalize(file))
    .filter((file) => {
      if (!isReachable(file, networkHost)) return false;
      // Past the drive a colon names a file's stream, never another file.
      const names = file.replace(/^[A-Za-z]:/, '').split('\\');
      return names.every((name) => !name.includes(':') && !DEVICE_NAME.test(name));
    });
}

/** The nearest folder upwards from `folder` (itself included) that holds `.git` (a folder, or a work tree's file), or null. */
export async function gitRoot(folder: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const p = platform === 'win32' ? path.win32 : path.posix;
  for (let dir = p.normalize(folder); ; dir = p.dirname(dir)) {
    try {
      const stat = await fsp.stat(p.join(dir, '.git'));
      if (stat.isDirectory() || stat.isFile()) return dir;
    } catch {
      // Not here.
    }
    if (p.dirname(dir) === dir) return null;
  }
}

/**
 * The context of a session's paths. A current folder on another server than the workspace's folder
 * is dropped before anything reads the disk.
 */
export async function terminalPathContext(session: {
  platform: NodeJS.Platform;
  home: string;
  hostname: string;
  /** The session's current folder, as its program reported it. */
  cwd: string | null;
  workspaceFolder: string;
  wsl: boolean;
}): Promise<TerminalPathContext> {
  const { platform, home, hostname, cwd, workspaceFolder, wsl } = session;
  const windows = platform === 'win32';
  const networkHost = (windows && networkHostOf(workspaceFolder)) || null;
  const current = cwd !== null && (!windows || isReachable(cwd, networkHost)) ? cwd : null;
  const root = current === null ? null : await gitRoot(current, platform);
  const folders = [current, root, workspaceFolder].filter((folder) => folder !== null);
  return { platform, home, hostname, folders: [...new Set(folders)], networkHost, wsl };
}

/** The first path `text` may name that exists as a regular file or a folder (links followed), or null. */
export async function findTerminalPath(text: string, context: TerminalPathContext): Promise<{ path: string; kind: PathKind } | null> {
  for (const candidate of terminalPathCandidates(text, context)) {
    try {
      const stat = await fsp.stat(candidate);
      if (stat.isFile()) return { path: candidate, kind: 'file' };
      if (stat.isDirectory()) return { path: withoutTrailingSeparator(candidate, context.platform), kind: 'folder' };
    } catch {
      // Missing or unreadable: the next one.
    }
  }
  return null;
}

function withoutTrailingSeparator(folder: string, platform: NodeJS.Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return folder.endsWith(p.sep) && p.parse(folder).root !== folder ? folder.slice(0, -1) : folder;
}
