// The bundled run-core (out/core/run-core.js) as a child process with a temp data folder and a
// clean bash, and the bundled CLI (out/cli/mindal.js) run against it. Used by tests that need a
// real Mindal without Electron (integration and scenario tests); the integration project's global
// setup bundles both first.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { endHosts } from './leftovers';
import { sanitizedEnv } from './test-env';

const repoRoot = join(import.meta.dirname, '..');
export const CLI = join(repoRoot, 'out', 'cli', 'mindal.js');
export const RUN_CORE = join(repoRoot, 'out', 'core', 'run-core.js');

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `command args` with `env`; resolves its exit code and output. */
export function runProcess(command: string, args: string[], env: Record<string, string>, cwd?: string, input?: string): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] as const });
    if (input !== undefined) {
      // A command may end without reading its stdin: the write then fails with EPIPE, no error here.
      child.stdin!.on('error', () => {});
      child.stdin!.end(input);
    }
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export interface RunCore {
  dataDir: string;
  home: string;
  socket: string;
  pid: number;
  /** `<dataDir>/bin/mindal`, the shim run-core wrote. */
  shim: string;
  /** A clean environment for processes that talk to this core (no MINDAL_SOCKET). */
  env: Record<string, string>;
  /** Runs the bundled CLI against this core; `env` is added. */
  cli: (args: string[], env?: Record<string, string>) => Promise<ProcessResult>;
  /** What it has written to stderr so far. */
  stderr: () => string;
  /** Ends it with a signal, which leaves the sessions' programs running (on Windows it is killed). */
  leave: (signal?: NodeJS.Signals) => Promise<void>;
  /** `leave`, then ends the programs too, as if the computer had been restarted. */
  stop: () => Promise<void>;
}

export interface RunCoreOptions {
  /**
   * The `HOME` of run-core and its sessions instead of `<root>/home` (the real-claude test gives
   * the real one: Claude's login lives there).
   */
  home?: string;
  /** Variables removed from the environment besides the ones `sanitizedEnv()` drops. */
  unset?: (name: string) => boolean;
  /** Variables added to the environment of run-core and its sessions (e.g. `HISTFILE`). */
  env?: Record<string, string>;
}

/**
 * Starts run-core with `<root>/data` and `<root>/home` (or `options.home`); keep `root` short
 * (socket path limit). Starting it again on the same `root` restarts the same Mindal.
 */
export async function startRunCore(root: string, options: RunCoreOptions = {}): Promise<RunCore> {
  const home = options.home ?? join(root, 'home');
  const dataDir = join(root, 'data');
  if (options.home === undefined) mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env: Record<string, string> = { ...sanitizedEnv(), HOME: home, SHELL: '/bin/bash', MINDAL_DATA_DIR: dataDir };
  delete env.ZDOTDIR;
  delete env.BASH_ENV;
  delete env.ENV;
  for (const name of Object.keys(env)) if (options.unset?.(name)) delete env[name];
  Object.assign(env, options.env);
  const child: ChildProcess = spawn(process.execPath, [RUN_CORE], { env: { ...env, MINDAL_TEST_SHELL: '/bin/bash --noprofile --norc', PS1: '$ ' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const line = await new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stdout! }).once('line', resolve);
    child.once('exit', (code) => reject(new Error(`run-core exited with ${code}: ${stderr}`)));
  });
  const ready = JSON.parse(line) as { socket: string; pid: number };
  const leave = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill(signal);
    await exited;
  };
  return {
    dataDir,
    home,
    socket: ready.socket,
    pid: ready.pid,
    shim: join(dataDir, 'bin', 'mindal'),
    env,
    cli: (args, extra = {}) => runProcess(process.execPath, [CLI, ...args], { ...env, ...extra }, root),
    stderr: () => stderr,
    leave,
    stop: async () => {
      await leave();
      await endHosts(dataDir);
    },
  };
}
