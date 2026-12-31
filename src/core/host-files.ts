// The files of the `mindal-host` processes in the data folder: the copy of the program that they
// run from (`host/<hash>/`) and the file that each one writes for the Mindal that comes later
// (`hosts/<session id>.json`).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, lstat, mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteAsync } from './atomic-write';
import { SHIM_NAMES } from './cli-shim';
import { parseHostFile, type HostFile } from './host-protocol';
import { createProcessTableReader } from './process-table';

const windows = process.platform === 'win32';
export const HOST_PROGRAM_NAME = windows ? 'mindal-host.exe' : 'mindal-host';

const programsFolder = (dataDir: string): string => join(dataDir, 'host');
export const hostsFolder = (dataDir: string): string => join(dataDir, 'hosts');
export const hostFilePath = (dataDir: string, id: string): string => join(hostsFolder(dataDir), `${id}.json`);

/** Whether an operation on a path failed because there is nothing at the path. */
const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** What an operation on a path gives, or null when there is nothing at the path. */
async function ifThere<T>(result: Promise<T>): Promise<T | null> {
  try {
    return await result;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

const readIfThere = (path: string): Promise<Buffer | null> => ifThere(readFile(path));

/** The names in a folder, none when it is not there; rejects when it cannot be read. */
const namesIn = async (folder: string): Promise<string[]> => (await ifThere(readdir(folder))) ?? [];

/**
 * Copies `mindal-host` into the data folder, where it goes on when Mindal is replaced or its disk
 * image is gone, and returns the copy's path. The folder is named after the content, so another
 * version never touches it. The bytes are written anew: a quarantine mark of a download stays
 * behind. A copy takes its place whole; one that is there already is only checked.
 */
export async function copyHostProgram(program: string, dataDir: string): Promise<string> {
  const content = await readFile(program);
  const folder = join(programsFolder(dataDir), createHash('sha256').update(content).digest('hex').slice(0, 32));
  const copy = join(folder, HOST_PROGRAM_NAME);
  const isThere = async (): Promise<boolean> => (await readIfThere(copy))?.equals(content) ?? false;
  if (await isThere()) return copy;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await atomicWriteAsync(copy, content, 0o700);
  } catch (error) {
    // Another Mindal may have been faster; on Windows its copy, once it runs, cannot be replaced.
    if (!(await isThere())) throw error;
  }
  return copy;
}

/** The folders in `host/` whose copy the `mindal` shims name (`cli-shim.ts`); rejects when a shim cannot be read. */
export async function hostProgramsOfShims(dataDir: string): Promise<string[]> {
  const texts = await Promise.all(SHIM_NAMES.map((name) => readIfThere(join(dataDir, 'bin', name))));
  return texts.flatMap((text) => [...(text?.toString() ?? '').matchAll(/[\\/]host[\\/](\w+)[\\/]mindal-host/g)].map((match) => match[1]!));
}

/**
 * Removes the copies of other versions, and what an interrupted copy left, except for those in the
 * folders `named` and those that a process runs from. On Windows the system refuses to remove a
 * running program; elsewhere the process table tells, and without it everything stays.
 */
export async function removeUnusedHostPrograms(dataDir: string, copy: string, named: ReadonlySet<string> = new Set()): Promise<void> {
  const folder = programsFolder(dataDir);
  const others = (await namesIn(folder))
    .filter((name) => !named.has(name))
    .map((name) => join(folder, name))
    .filter((path) => join(path, HOST_PROGRAM_NAME) !== copy);
  if (others.length > 0) {
    const table = windows ? [] : await createProcessTableReader().read();
    if (table === null) return;
    for (const path of others) {
      // Only the end of the path: `ps` may show other characters of a data folder in its own way.
      const program = join(path, HOST_PROGRAM_NAME).slice(folder.length);
      if (table.some((entry) => entry.commandLine.includes(program))) continue;
      await rm(path, { recursive: true, force: true }).catch(() => {});
    }
  }
  const unfinished = (await namesIn(join(copy, '..'))).filter((name) => name.endsWith('.tmp'));
  // Another Mindal that writes one now finds the copy in its place.
  for (const name of unfinished) await rm(join(copy, '..', name), { force: true }).catch(() => {});
}

/** The sessions for which there is a host file; rejects when the folder is there and cannot be read. */
export async function hostedSessions(dataDir: string): Promise<string[]> {
  return (await namesIn(hostsFolder(dataDir))).flatMap((name) => /^([\w-]+)\.json$/.exec(name)?.[1] ?? []);
}

/** The host file of a session: null when there is none, `unreadable` when it is no host file. */
export async function readHostFile(dataDir: string, id: string): Promise<HostFile | 'unreadable' | null> {
  try {
    const text = await readIfThere(hostFilePath(dataDir, id));
    return text === null ? null : (parseHostFile(text.toString()) ?? 'unreadable');
  } catch {
    return 'unreadable';
  }
}

/** What `SessionBackend.runOf` tells of the host with this token: a digest, since no other file holds the token. */
export const runOfToken = (token: string): string => createHash('sha256').update(token).digest('hex').slice(0, 32);

/** `SessionBackend.runOf` by the host file. */
export function hostRun(dataDir: string, id: string): string | null | undefined {
  try {
    const file = parseHostFile(readFileSync(hostFilePath(dataDir, id), 'utf8'));
    return file ? runOfToken(file.token) : undefined;
  } catch (error) {
    return isMissing(error) ? null : undefined;
  }
}

/**
 * When the host of a file wrote it (ms since 1970): its PID was the host's then. Null when another
 * host's file is there by now, or none.
 */
export async function hostFileTime(dataDir: string, id: string, file: HostFile): Promise<number | null> {
  const handle = await open(hostFilePath(dataDir, id)).catch(() => null);
  if (!handle) return null;
  try {
    const present = parseHostFile(await handle.readFile('utf8'));
    return present?.token === file.token ? (await handle.stat()).mtimeMs : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** Whether a process with this PID exists, whoever it is. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it is there, but not ours.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The command line of a process, '' when it is gone, or null when that cannot be told. */
function commandLine(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }, (error, stdout, stderr) => {
      // `ps` ends with 1 when it finds no such process, but also when it does not know an option.
      if (error && !(error.code === 1 && stdout === '' && stderr === '')) resolve(null);
      else resolve(stdout.trim());
    });
  });
}

/**
 * Whether the process of a host file is that host: null when that cannot be told. The PID alone
 * says nothing, since another process may have it by now; the command line holds the program's name
 * and the session's ID.
 */
export async function isHostProcess(file: HostFile, id: string): Promise<boolean | null> {
  if (!processExists(file.pid)) return false;
  if (windows) return null;
  const line = await commandLine(file.pid);
  return line === null ? null : line.includes(HOST_PROGRAM_NAME) && line.split(/\s/).includes(id);
}

/**
 * Whether the host of a file that could not be reached is certainly gone. `code` is the system's
 * error: on Windows a named pipe is there for as long as its process.
 */
export async function isHostGone(file: HostFile, id: string, code?: string): Promise<boolean> {
  if (windows && code === 'ENOENT') return true;
  return (await isHostProcess(file, id)) === false;
}

/** Removes what a host that is gone left: its file, unless a later host has put its own there, and its socket. */
export async function removeHostFiles(dataDir: string, id: string, file: HostFile): Promise<void> {
  const present = await readHostFile(dataDir, id);
  if (present !== null && present !== 'unreadable' && present.token === file.token) await rm(hostFilePath(dataDir, id), { force: true });
  if (windows) return;
  const isSocket = await lstat(file.socket).then((found) => found.isSocket(), () => false);
  if (isSocket) await rm(file.socket, { force: true });
}

/** Removes host files that were never finished; their hosts are gone. */
export async function removeUnfinishedHostFiles(dataDir: string): Promise<void> {
  for (const name of await namesIn(hostsFolder(dataDir))) {
    const pid = Number(/\.json\.(\d+)-\d+\.tmp$/.exec(name)?.[1]);
    if (pid && !processExists(pid)) await rm(join(hostsFolder(dataDir), name), { force: true }).catch(() => {});
  }
}

export async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}
