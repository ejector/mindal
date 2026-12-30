// Captures the login-shell environment once and builds session environments.
// Exec sessions run with the captured login environment (like VS Code's "resolve shell
// environment"), so a program started from an app launched by Finder still sees the user's PATH.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import { basename } from 'node:path';
import { pathKey, userShell } from './shell';

export type Env = Record<string, string>;

/** A process environment as given (`process.env`, a test's env): values may be undefined. */
export type EnvVars = Record<string, string | undefined>;

/** True for a variable that must never reach a session (and is dropped from the login env). */
export function isStrippedVariable(key: string): boolean {
  return (
    key === 'CLAUDECODE' ||
    key.startsWith('CLAUDE_CODE_') ||
    key === 'CLAUDE_JOB_DIR' ||
    key.startsWith('MINDAL_') ||
    key === 'ELECTRON_RUN_AS_NODE' ||
    key === 'ELECTRON_RENDERER_URL'
  );
}

/**
 * Takes out what the start of an AppImage adds: its own variables, and its mounted folder in PATH,
 * LD_LIBRARY_PATH and the like. The folder is gone when Mindal is closed, and a program that goes on
 * must not have loaded a library from it.
 */
function dropAppImage(env: Env): void {
  const { APPDIR: mounted } = env;
  if (!mounted || !env.APPIMAGE) return;
  for (const key of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD']) delete env[key];
  for (const [key, value] of Object.entries(env)) {
    if (!value.includes(mounted)) continue;
    const rest = value.split(':').filter((path) => path !== mounted && !path.startsWith(`${mounted}/`));
    if (rest.some((path) => path !== '')) env[key] = rest.join(':');
    else delete env[key];
  }
}

/** A copy of `env` without undefined values, stripped variables and what an AppImage adds. */
export function sanitizeEnv(env: Record<string, string | undefined>): Env {
  const out: Env = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isStrippedVariable(key)) continue;
    out[key] = value;
  }
  dropAppImage(out);
  return out;
}

export interface SessionEnvOptions {
  /** The base environment (process env for shells, captured login env for exec); sanitized here. */
  base: Record<string, string | undefined>;
  sessionId: string;
  workspaceId: string;
  /** The API socket or named pipe path. */
  socket: string;
  /** The folder with the `mindal` shim; put first on PATH. */
  binDir: string;
  /** The run id of the session's program (`MINDAL_RUN_ID`, random per start of one); left out when not given. */
  runId?: string;
  platform?: NodeJS.Platform;
}

/**
 * The environment of a session: the sanitized base plus `MINDAL_SOCKET`, `MINDAL_SESSION_ID`,
 * `MINDAL_WORKSPACE_ID`, `MINDAL_BIN`, `MINDAL_RUN_ID` (when `runId` is given), `TERM`,
 * `COLORTERM` and PATH with the bin folder first. The process that holds the session adds its own
 * PID as `MINDAL_APP_PID`: there `mindal status set --hook` stops walking up the process tree (the
 * session's root process is its child). `MINDAL_RUN_ID` tells a report from this program from
 * one of an earlier program of the session.
 */
export function sessionEnv(options: SessionEnvOptions): Env {
  const platform = options.platform ?? process.platform;
  const env = sanitizeEnv(options.base);
  const key = pathKey(env, platform);
  const sep = platform === 'win32' ? ';' : ':';
  const rest = (env[key] ?? '').split(sep).filter((dir) => dir !== '' && dir !== options.binDir);
  env[key] = [options.binDir, ...rest].join(sep);
  env.MINDAL_SOCKET = options.socket;
  env.MINDAL_SESSION_ID = options.sessionId;
  env.MINDAL_WORKSPACE_ID = options.workspaceId;
  env.MINDAL_BIN = options.binDir;
  if (options.runId !== undefined) env.MINDAL_RUN_ID = options.runId;
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

export interface CaptureOptions {
  /** The login shell to ask; defaults to the user's shell. */
  shell?: string;
  /** The environment the shell starts with; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Give up after this long and use the fallback; default 10 s. */
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

/** Parses `env -0` output; returns null when it does not look like an environment. */
export function parseEnvNul(output: string): Env | null {
  const env: Env = {};
  let count = 0;
  for (const entry of output.split('\0')) {
    if (entry === '') continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
    count++;
  }
  return count > 0 ? env : null;
}

/**
 * Runs the user's shell as an interactive login shell once (`-l -i -c 'env -0'`) and returns its
 * environment, sanitized. On Windows, on a timeout or on any failure it returns the sanitized
 * starting environment instead: it never rejects.
 */
export function captureLoginEnv(options: CaptureOptions = {}): Promise<Env> {
  const platform = options.platform ?? process.platform;
  const startEnv = options.env ?? process.env;
  const fallback = sanitizeEnv(startEnv);
  if (platform === 'win32') return Promise.resolve(fallback);

  const shell = options.shell ?? userShell(startEnv);
  const name = basename(shell);
  const interactive = ['bash', 'zsh', 'fish', 'ksh', 'mksh'].includes(name);
  const mark = `__MINDAL_ENV_${randomBytes(6).toString('hex')}__`;
  const command = `printf '%s' ${mark}; env -0; printf '%s' ${mark}`;
  const args = [...(interactive ? ['-l', '-i'] : ['-l']), '-c', command];

  return new Promise((resolve) => {
    let settled = false;
    let output = '';
    let timer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (env: Env) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A background process started by an rc file may still hold stdout: keep draining it, but
      // do not let it keep Node alive.
      (child?.stdout as Socket | null | undefined)?.unref?.();
      child?.unref();
      resolve(env);
    };
    /** The environment between the markers, once both have arrived. */
    const parsed = (): Env | null => {
      const start = output.indexOf(mark);
      if (start < 0) return null;
      // `env -0` ends every entry with NUL, so the closing marker follows a NUL.
      const end = output.indexOf(`\0${mark}`, start + mark.length);
      if (end < 0) return null;
      const env = parseEnvNul(output.slice(start + mark.length, end + 1));
      return env ? sanitizeEnv(env) : null;
    };
    try {
      child = spawn(shell, args, {
        env: { ...sanitizeEnv(startEnv), MINDAL_RESOLVING_ENVIRONMENT: '1' },
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true, // own process group, so a timeout can kill whatever the rc files started
      });
    } catch {
      return finish(fallback);
    }
    const pid = child.pid;
    timer = setTimeout(() => {
      try {
        // Once the shell itself is gone, the number may be another process's.
        if (pid && child?.exitCode === null && child.signalCode === null) process.kill(-pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
      finish(parsed() ?? fallback);
    }, options.timeoutMs ?? 10_000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return;
      output += chunk;
      // Accept the environment as soon as it is complete, without waiting for stdout to close.
      const env = parsed();
      if (env) finish(env);
    });
    child.on('error', () => finish(fallback));
    child.on('close', () => finish(parsed() ?? fallback));
  });
}
