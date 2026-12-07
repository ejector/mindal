// Entry point that runs the core without Electron (tests, the scenario test, perf):
//   node out/core/run-core.js --data-dir <dir> [--shell "<command line>"]
// `MINDAL_DATA_DIR` and `MINDAL_TEST_SHELL` work as well. The data folder is required, so the
// runner never touches the real app data. Once started it prints one JSON line
// `{"ready": true, "pid", "dataDir", "socket", "corruptStateCopy"}` to stdout; SIGTERM, SIGINT or
// SIGHUP save the snapshots and the state, kill the sessions and exit with 0.
// The API server is added in Task 6.
import { resolve } from 'node:path';
import { startCore } from './core';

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
  const core = await startCore({ dataDir: args.dataDir, shellOverride: args.shell });
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    core.shutdown().then(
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
