// Finds what a test run left running. A run gets a folder of its own for its temp folders; every
// process that a test starts for a Mindal in there names it in its command line (`mindal-host
// <data folder> <session>`), so one that names it after the run was left behind.
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createProcessTableReader, type ProcessEntry } from '../src/core/process-table';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The processes, other than this one, whose command line contains `text`; those that end soon are waited for. */
export async function leftovers(text: string, timeoutMs = 5000): Promise<ProcessEntry[]> {
  const table = createProcessTableReader();
  for (const end = Date.now() + timeoutMs; ; await wait(200)) {
    const entries = await table.readFresh();
    if (!entries) throw new Error('The process table cannot be read: nobody knows whether the tests left something running');
    const found = entries.filter((entry) => entry.pid !== process.pid && entry.commandLine.includes(text));
    if (found.length === 0 || Date.now() > end) return found;
  }
}

/** Throws when a Mindal that has quit left the process of a session in its data folder. */
export function checkHostsEnded(dataDir: string): void {
  const hosts = join(dataDir, 'hosts');
  const left = existsSync(hosts) ? readdirSync(hosts) : [];
  if (left.length > 0) throw new Error(`Mindal has quit and left the processes of these sessions: ${left.join(', ')}`);
}

/**
 * The global setup of a test runner: makes the temp folder of the run and lets everything in it use
 * that. The returned function is the teardown: what still runs is ended, the folder is removed, and
 * it rejects if there was something.
 */
export default function startTestRun(): () => Promise<void> {
  // Short: a socket path has room for about 100 characters.
  const folder = realpathSync(mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'mt-')));
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = folder;
  return async () => {
    const left = await leftovers(basename(folder));
    for (const { pid } of left) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It ended meanwhile.
      }
    }
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    if (left.length > 0) throw new Error(`The tests left ${left.length} running:\n${left.map((entry) => `${entry.pid} ${entry.commandLine}`).join('\n')}`);
  };
}
