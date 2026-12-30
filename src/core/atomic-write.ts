// Atomic file writes shared by persistence, the CLI shims and `mindal setup claude`: the data goes
// to a temp file next to `path`, is flushed to disk, gets its mode and is renamed over `path`;
// then the folder is flushed. A crash leaves either the old or the new content.
// `atomicWrite` blocks; `atomicWriteAsync` (history snapshots) does the same without blocking.
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { open, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Folder fsync is not possible on Windows. */
const CAN_FSYNC_DIR = process.platform !== 'win32';

/** Flushes a folder's entries (a rename) to disk; ignored on failure (some file systems do not support it). */
function fsyncDirSync(dir: string): void {
  if (!CAN_FSYNC_DIR) return;
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best effort.
  }
}

/** `fsyncDirSync` without blocking. */
async function fsyncDirAsync(dir: string): Promise<void> {
  if (!CAN_FSYNC_DIR) return;
  try {
    const handle = await open(dir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best effort.
  }
}

/**
 * Writes `path` atomically with `mode` (set after the write, so the umask cannot narrow it). The
 * folder must exist. On failure the temp file is removed and the old content stays.
 */
export function atomicWrite(path: string, content: string, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    const fd = openSync(tmp, 'w', mode);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  fsyncDirSync(dirname(path));
}

let asyncTmpCounter = 0;

/** How long a rename on Windows is retried while another handle holds the target (ms). */
const WIN_RENAME_RETRY_MS = 2_000;

/**
 * `rename` that, on Windows, retries while the target is busy: replacing a file fails with EPERM,
 * EACCES or EBUSY while another rename onto it, a reader or an antivirus scanner holds it (what
 * graceful-fs and VS Code do). A target that is a folder fails at once.
 */
async function renameAsync(from: string, to: string): Promise<void> {
  if (process.platform !== 'win32') return rename(from, to);
  const start = Date.now();
  for (let delay = 10; ; delay = Math.min(delay * 2, 100)) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const busy = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!busy || Date.now() - start >= WIN_RENAME_RETRY_MS) throw error;
      if (await stat(to).then((s) => s.isDirectory(), () => false)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * `atomicWrite` without blocking the event loop. Each call writes its own temp file
 * (`<path>.<pid>-<n>.tmp`), so overlapping writes of the same file never mix their data.
 */
export async function atomicWriteAsync(path: string, content: string | Uint8Array, mode = 0o600): Promise<void> {
  const tmp = `${path}.${process.pid}-${++asyncTmpCounter}.tmp`;
  try {
    const handle = await open(tmp, 'w', mode);
    try {
      await handle.writeFile(content);
      await handle.sync();
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await renameAsync(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  await fsyncDirAsync(dirname(path));
}
