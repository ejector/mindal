// Shared by the tests of the packaged app: its executable, a launch as on a machine without the
// tools that build it, its shim, and a program for its sessions that counts and reports.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect } from '@playwright/test';
import { DEFAULT_ROWS } from '../../src/core/session-host';
import type { Session } from '../../src/core/types';
import { launchApp, repoRoot, sessionRow, stubMessageBox, terminalSize, terminalText, windows, type LaunchedApp } from '../e2e/helpers';
import { until } from '../host-process';
import { TestProcesses } from '../processes';
import { sanitizedEnv } from '../test-env';

export const release = join(repoRoot, 'release');

/** What the tests look at by PID: an agent's program and the process of its session. */
export const processes = new TestProcesses();

/** The answers to the quit question. */
export const [LEAVE, STOP] = [0, 1];

/** The unpacked build in `release/`, or the one that `MINDAL_PACKAGED_APP` names. */
export function defaultExecutable(): string {
  if (process.env.MINDAL_PACKAGED_APP) return process.env.MINDAL_PACKAGED_APP;
  if (process.platform === 'darwin') return join(release, 'mac-arm64', 'Mindal.app', 'Contents', 'MacOS', 'Mindal');
  if (windows) return join(release, 'win-unpacked', 'Mindal.exe');
  return join(release, 'linux-unpacked', 'mindal');
}

/** What builds `mindal-host`. A session's PATH is the login shell's: macOS runners have a `rustup` there, alone. */
const BUILD_TOOLS = ['cargo', 'rustc', 'zig'];

/** The variables of a machine on which nobody builds Mindal: no Rust and no Zig on PATH, nor named elsewhere. */
export function withoutBuildTools(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(CARGO|RUSTUP|RUST|ZIG)_/.test(key)) env[key] = '';
    if (key.toUpperCase() !== 'PATH') continue;
    const hasTool = (folder: string): boolean => BUILD_TOOLS.some((tool) => existsSync(join(folder, windows ? `${tool}.exe` : tool)));
    env[key] = value!.split(delimiter).filter((folder) => folder !== '' && !hasTool(folder)).join(delimiter);
  }
  return env;
}

/** Launches a packaged app that asks its questions, as for a user. */
export function launchPackaged(executable: string, dataDir: string): Promise<LaunchedApp> {
  return launchApp({ executable, dataDir, env: { ...withoutBuildTools(), MINDAL_TEST_AUTO_CONFIRM: '' } });
}

/** Quits the app; what runs in its sessions goes on. */
export async function leave({ app }: LaunchedApp): Promise<void> {
  await stubMessageBox(app, LEAVE);
  const closed = app.waitForEvent('close');
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await closed;
}

/** Quits the app and ends what runs; fails when a process of a session is left. */
export async function stop(launched: LaunchedApp): Promise<void> {
  await stubMessageBox(launched.app, STOP);
  await launched.close();
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the app's shim from outside the app: `bin/mindal`, or `bin\mindal.cmd` through cmd.exe. */
export function mindal(dataDir: string, args: string[]): Promise<CliResult> {
  const shim = join(dataDir, 'bin', windows ? 'mindal.cmd' : 'mindal');
  // Node runs a .cmd file only through a shell, which joins the arguments as they are.
  const file = windows ? `"${shim}"` : shim;
  const argv = windows ? args.map((arg) => `"${arg}"`) : args;
  return new Promise((resolve) => {
    execFile(file, argv, { env: sanitizedEnv(), shell: windows }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

export async function sessions(dataDir: string): Promise<Session[]> {
  const { code, stdout, stderr } = await mindal(dataDir, ['session', 'list', '--json']);
  expect(code, stderr).toBe(0);
  return JSON.parse(stdout) as Session[];
}

/** One call of the shim by an agent. */
export interface Call {
  step: number;
  code: number | null;
  output: string;
  ms: number;
}

/**
 * A program in a session of its own that prints `tick N`. One that reports calls `mindal status set`
 * again and again, one call after the other, until there is a file `stop`; every second one as an
 * agent's hook does it, with its JSON on stdin.
 */
export class Agent {
  private constructor(
    readonly dataDir: string,
    readonly name: string,
    readonly id: string,
    readonly pid: number,
  ) {}

  /**
   * Starts it, and lets it count once the window shows its session: a session starts with fewer rows
   * than the window has, and on Windows the lines that come back from the history when it grows are
   * painted over by ConPTY.
   */
  static async start({ window }: LaunchedApp, dataDir: string, name: string, reports = false): Promise<Agent> {
    const home = join(dataDir, 'home');
    writeFileSync(
      join(home, 'agent.cjs'),
      `const { appendFileSync, existsSync, writeFileSync } = require('fs');
const { spawn, spawnSync } = require('child_process');
const [name, reports] = process.argv.slice(2);
const found = ${JSON.stringify(BUILD_TOOLS)}.filter((tool) => !spawnSync(tool, ['--version'], { windowsHide: true }).error);
writeFileSync(name + '.json', JSON.stringify({ pid: process.pid, found }));
let tick = 0;
setInterval(() => (tick || existsSync(name + '.go')) && console.log('tick ' + ++tick), 100);
function report(step) {
  if (existsSync('stop')) return writeFileSync('stopped', '');
  const began = Date.now();
  const isHook = step % 2 === 0;
  const child = spawn(\`mindal status set \${process.env.MINDAL_SESSION_ID} working --msg "step \${step}"\${isHook ? ' --hook' : ''}\`, { shell: true, windowsHide: true });
  child.stdin.on('error', () => {});
  child.stdin.end(isHook ? JSON.stringify({ hook_event_name: 'PostToolUse', transcript_path: '/t', tool_response: 'x'.repeat(200000) }) : '');
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
  child.on('close', (code) => {
    appendFileSync('calls.jsonl', JSON.stringify({ step, code, output, ms: Date.now() - began }) + '\\n');
    report(step + 1);
  });
}
if (reports) report(1);
`,
    );
    // By its path: Node may lie beside one of the tools that are not on PATH.
    const line = `"${process.execPath}" agent.cjs ${name}${reports ? ' reports' : ''}`;
    // A quote in an argument would go through cmd.exe on Windows.
    writeFileSync(join(home, `${name}.cmd`), `@${line}\r\n`);
    const made = await mindal(dataDir, ['session', 'new', '--workspace', 'default', '--name', name, '--exec', windows ? `${name}.cmd` : line, '--json']);
    expect(made.code, made.stderr).toBe(0);
    const { id } = JSON.parse(made.stdout) as Session;
    const file = join(home, `${name}.json`);
    const { pid, found } = await until(`${name} runs`, () => existsSync(file) && readFileSync(file, 'utf8') !== '' && (JSON.parse(readFileSync(file, 'utf8')) as { pid: number; found: string[] }), 60_000);
    expect(found, 'what builds Mindal is not there').toEqual([]);
    await sessionRow(window, name).click();
    await expect(window.locator('.session.selected')).toContainText(name);
    await expect.poll(async () => (await terminalSize(window, id))?.rows, 'it has the size of the window').not.toBe(DEFAULT_ROWS);
    writeFileSync(join(home, `${name}.go`), '');
    processes.note(pid, { commandLine: 'agent.cjs' });
    return new Agent(dataDir, name, id, pid);
  }

  /** The PID of the process that holds its session, which runs. */
  get hostPid(): number {
    const { pid } = JSON.parse(readFileSync(join(this.dataDir, 'hosts', `${this.id}.json`), 'utf8')) as { pid: number };
    return processes.note(pid, { commandLine: this.id });
  }

  calls(): Call[] {
    const file = join(this.dataDir, 'home', 'calls.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as Call) : [];
  }

  /** Waits until it has called the shim that many times more. */
  async callsMore(count: number): Promise<void> {
    const before = this.calls().length;
    await until(`${count} more calls were made`, () => this.calls().length >= before + count, 60_000);
  }

  /** Lets it make no more calls and returns all of them. */
  async endCalls(): Promise<Call[]> {
    writeFileSync(join(this.dataDir, 'home', 'stop'), '');
    await until('the last call has ended', () => existsSync(join(this.dataDir, 'home', 'stopped')), 60_000);
    return this.calls();
  }

  /** Its session in the window goes on counting, and has every number from 1 on. */
  async expectNoGap({ window }: LaunchedApp): Promise<void> {
    await sessionRow(window, this.name).click();
    const ticks = async (): Promise<number[]> => [...(await terminalText(window, this.id)).matchAll(/^tick (\d+) *$/gm)].map((match) => Number(match[1]));
    await expect.poll(async () => (await ticks()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const { length } = await ticks();
    await expect.poll(async () => (await ticks()).length, { timeout: 30_000 }).toBeGreaterThan(length + 5);
    const all = await ticks();
    expect(all).toEqual(all.map((_, i) => i + 1));
  }
}

/** The copies of `mindal-host` in the data folder, by the name of their folder. */
export const copies = (dataDir: string): string[] => readdirSync(join(dataDir, 'host'));

/** On macOS: no copy carries a quarantine mark, and each has a valid signature. */
export function checkCopies(dataDir: string): void {
  if (process.platform !== 'darwin') return;
  for (const name of copies(dataDir)) {
    const copy = join(dataDir, 'host', name, 'mindal-host');
    expect(execFileSync('xattr', [copy], { encoding: 'utf8' })).not.toContain('quarantine');
    execFileSync('codesign', ['--verify', '--strict', copy]);
  }
}

/** Marks files as macOS marks what a browser has downloaded. */
export function quarantine(path: string): void {
  execFileSync('xattr', ['-r', '-w', 'com.apple.quarantine', '0081;00000000;Browser;', path]);
}
