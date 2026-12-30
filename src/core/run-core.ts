// Entry point that runs the core without Electron (tests, the scenario test):
//   node out/core/run-core.js --data-dir <dir> [--shell "<command line>"]
// `MINDAL_DATA_DIR` and `MINDAL_TEST_SHELL` work as well. The data folder is required, so the
// runner never touches the real app data. Once started it prints one JSON line
// `{"ready": true, "pid", "dataDir", "socket", "corruptStateCopy"}` to stdout; SIGTERM, SIGINT or
// SIGHUP save the snapshots and the state, leave the sessions' programs running for the next start
// and exit with 0.
// It serves the agent API on the data folder's socket and writes the `mindal` shim (run with
// this `node`) into `<dataDir>/bin` once the socket is taken, before the sessions start.
import { join, resolve } from 'node:path';
import { writeCliShim } from './cli-shim';
import { startCore } from './core';
import { HOST_PROGRAM_NAME } from './host-files';
import { HostBackend, programForShim } from './session-backend';

export interface RunCoreArgs {
  dataDir: string;
  shell?: string;
}

/** Parses the runner's arguments; throws a usage error. */
export function parseRunCoreArgs(argv: string[], env: Record<string, string | undefined> = process.env): RunCoreArgs {
  let dataDir = env.MINDAL_DATA_DIR || undefined;
  let shell = env.MINDAL_TEST_SHELL || undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--data-dir') dataDir = value();
    else if (arg === '--shell') shell = value();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!dataDir) throw new Error('The data folder is required: --data-dir <dir> or MINDAL_DATA_DIR');
  return { dataDir: resolve(dataDir), shell };
}

async function main(): Promise<void> {
  let args: RunCoreArgs;
  try {
    args = parseRunCoreArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`run-core: ${(error as Error).message}\n`);
    process.exit(2);
  }
  // `mindal-host` lies in out/host.
  const backend = new HostBackend({ dataDir: args.dataDir, program: join(__dirname, '..', 'host', HOST_PROGRAM_NAME) });
  // The bundle lives in out/core; the CLI bundle next to it in out/cli. Written only once the
  // socket is taken: a core already serving this data folder (the app) keeps its own shim.
  const writeShim = async (): Promise<void> => {
    const host = await programForShim(backend);
    await writeCliShim({ binDir: join(args.dataDir, 'bin'), dataDir: args.dataDir, runtime: process.execPath, script: join(__dirname, '..', 'cli', 'mindal.js'), host });
  };
  const core = await startCore({ backend, dataDir: args.dataDir, shellOverride: args.shell, api: true, beforeStart: writeShim });
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    core.shutdown('leave').then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(`run-core: shutdown failed: ${String(error)}\n`);
        process.exit(1);
      },
    );
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, stop);
  const ready = { ready: true, pid: process.pid, dataDir: core.dataDir, socket: core.socketPath, corruptStateCopy: core.corruptStateCopy };
  process.stdout.write(`${JSON.stringify(ready)}\n`);
}

// Run only as the entry point (the bundle), not when a test imports `parseRunCoreArgs`.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`run-core: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  });
}
