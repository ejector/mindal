// The app's `mindal` shims: Electron runs the bundled CLI as Node (`ELECTRON_RUN_AS_NODE=1`).
// Main calls this at start, once the socket is taken; the writer itself is host-free (`src/core/cli-shim.ts`).
import { join } from 'node:path';
import { app } from 'electron';
import { writeCliShim } from '../core/cli-shim';

/** Writes `<binDir>/mindal` and `mindal.cmd` for this Electron app; `host`: the copy of `mindal-host`, if there is one. Returns the POSIX shim's path. */
export function writeElectronCliShim(binDir: string, dataDir: string, host?: string): Promise<string> {
  return writeCliShim({
    binDir,
    dataDir,
    runtime: process.execPath,
    script: join(app.getAppPath(), 'out', 'cli', 'mindal.js'),
    electronAsNode: true,
    host,
  });
}
