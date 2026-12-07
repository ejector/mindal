// Atomic file writes shared by persistence, the CLI shims and `mindal setup claude`: the data goes
// to `<path>.<pid>.tmp`, is flushed to disk and renamed over `path`, so a crash leaves either the
// old or the new content.
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** Flushes a folder's entries (a rename) to disk; not possible on Windows, ignored on failure. */
export function fsyncDirSync(dir: string): void {
  if (process.platform === 'win32') return;
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best effort: some file systems do not support it.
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
