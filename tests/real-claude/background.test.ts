// Opt-in test against the real `claude` in the background (`MINDAL_REAL_CLAUDE=1 npm run
// test:real-claude`): reproduces the bug of a Claude supervisor started from a Mindal session of
// an earlier run. Session A of run 1 starts the supervisor with `claude --bg`; the core restarts on
// the same data folder; session B of run 2 runs `claude attach <jobId>` and sends a prompt; B gets
// `working`, then `done` and a bar, and A is left alone.
//
// It uses the real Claude login and config (an exception to the test isolation rules: no login
// exists in a temp `CLAUDE_CONFIG_DIR`): run-core's sessions get the real `HOME` and no
// `CLAUDE_CONFIG_DIR`, still without inherited `MINDAL_*`, `CLAUDECODE`, `CLAUDE_CODE_*` or
// `CLAUDE_JOB_DIR`. The hooks and status line come from `--settings` (a temp file naming this
// core's shim), never from `settings.json`; Claude adds the user's own hooks, so assertions do not
// count reports. Costs two Haiku turns. Leaves a trust entry for its temp folder in
// `~/.claude.json` and the sessions' transcripts in `~/.claude/projects`.
//
// Skipped (with the reason printed) unless `MINDAL_REAL_CLAUDE=1`, off macOS/Linux, or while a
// Claude supervisor already runs (its sessions carry another shell's environment; stop background
// sessions first). It stops its own sessions (`claude stop`), and the supervisor (`claude daemon
// stop`) only when it started it and no other background session is listed.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mergeHooks, mergeStatusLine } from '../../src/cli/setup-claude';
import type { BarItem, Session } from '../../src/core/protocol';
import { CLI, runProcess, startRunCore, type RunCore } from '../run-core-process';

const enabled = process.env.MINDAL_REAL_CLAUDE === '1';
const posix = process.platform !== 'win32';

/** Variables of the developer's Claude session that must not reach the test's `claude`. */
const leaked = (name: string) =>
  name === 'CLAUDE_CONFIG_DIR' || name === 'CLAUDE_EFFORT' || name === 'CLAUDE_PID' || name === 'AI_AGENT' || name.startsWith('npm_');

let core: RunCore | undefined;
let root = '';
let events: ChildProcess | undefined;
const started: string[] = [];
let startedSupervisor = false;

/** The environment of the `claude` commands this test runs itself (status, stop, agents). */
function claudeCliEnv(): Record<string, string> {
  const { MINDAL_DATA_DIR: _dataDir, ...env } = core!.env;
  return env;
}

async function claude(args: string[]) {
  return runProcess('claude', args, claudeCliEnv(), root);
}

/**
 * Whether a Claude supervisor runs, from `claude daemon status`: exit 1 with "not running", or
 * exit 0 with its `pid:`. Throws with the output on anything else.
 */
async function supervisorRunning(): Promise<boolean> {
  const result = await claude(['daemon', 'status']);
  const output = result.stdout + result.stderr;
  if (result.code === 1 && /^\s*(pid:\s*)?not running\b/m.test(output)) return false;
  if (result.code === 0 && /^\s*pid:\s*\d+/m.test(output)) return true;
  throw new Error(`unrecognized \`claude daemon status\` (exit ${result.code}):\n${output}`);
}

/** An entry of `claude agents --json` (the fields this test reads). */
interface Agent {
  pid: number;
  id: string;
  cwd: string;
  kind: string;
  status?: string;
  state?: string;
}

/** `claude agents --json`, or the reason it has an unexpected shape. */
async function agents(): Promise<Agent[] | string> {
  const listed = await claude(['agents', '--json']);
  console.log(`claude agents --json: ${listed.stdout.slice(0, 1000)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(listed.stdout);
  } catch {
    return `unreadable \`claude agents --json\`: ${listed.stdout.slice(0, 200)} ${listed.stderr.slice(0, 200)}`;
  }
  const valid =
    Array.isArray(parsed) &&
    parsed.every(
      (a: unknown) =>
        typeof a === 'object' &&
        a !== null &&
        typeof (a as Agent).pid === 'number' &&
        typeof (a as Agent).id === 'string' &&
        typeof (a as Agent).cwd === 'string' &&
        ((a as Agent).kind === 'background' || (a as Agent).kind === 'interactive') &&
        ['status', 'state'].every((key) => !(key in a) || typeof (a as Record<string, unknown>)[key] === 'string'),
    );
  return valid ? (parsed as Agent[]) : `unexpected \`claude agents --json\` shape: ${listed.stdout.slice(0, 200)}`;
}

/** A background session that has not ended. */
function liveBackground(agent: Agent): boolean {
  return agent.kind === 'background' && !/^(stopped|exited|done|completed|failed|finished|killed)$/i.test(agent.state ?? agent.status ?? '');
}

/** Whether `cwd` is this test's temp folder or inside it. */
function ours(cwd: string): boolean {
  return cwd === root || cwd.startsWith(`${root}/`);
}

async function stopJob(job: string): Promise<void> {
  const result = await claude(['stop', job]);
  console.log(`claude stop ${job}: ${(result.stdout + result.stderr).trim()}`);
}

/** `supervisorRunning()` for cleanup: an unrecognized status counts as running (left alone). */
async function supervisorMaybeRunning(): Promise<boolean> {
  try {
    return await supervisorRunning();
  } catch (error) {
    console.log(String(error));
    return true;
  }
}

async function cli(args: string[]) {
  const result = await core!.cli(args);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout;
}

async function read(id: string): Promise<string> {
  return cli(['session', 'read', id]);
}

/** Waits until `id`'s screen and history match `pattern`; returns the match. */
async function waitForScreen(id: string, pattern: RegExp, timeout = 60_000): Promise<RegExpExecArray> {
  let match: RegExpExecArray | null = null;
  let text = '';
  await vi.waitFor(
    async () => {
      text = await read(id);
      match = pattern.exec(text);
      if (!match) throw new Error(`${pattern} not in:\n${text.slice(-3000)}`);
    },
    { timeout, interval: 300 },
  );
  return match!;
}

async function session(id: string): Promise<Session> {
  const found = (JSON.parse(await cli(['session', 'list', '--json'])) as Session[]).find((s) => s.id === id);
  expect(found, `session ${id}`).toBeDefined();
  return found!;
}

/** How many times `text` is on `id`'s screen and history, whitespace ignored (lines wrap). */
async function occurrences(id: string, text: string): Promise<number> {
  const squeezed = text.replace(/\s+/g, '');
  return (await read(id)).replace(/\s+/g, '').split(squeezed).length - 1;
}

/**
 * Types `text`, waits until it is on the screen, then presses Enter as a separate key (a TUI
 * takes a pasted newline as text).
 */
async function typeLine(id: string, text: string): Promise<void> {
  const before = await occurrences(id, text);
  await cli(['session', 'write', id, text]);
  await vi.waitFor(async () => expect(await occurrences(id, text)).toBeGreaterThan(before), { timeout: 10_000, interval: 100 });
  await cli(['session', 'press', id, 'enter']);
}

/** Collects `session.status` / `session.bar` events of this core (run 2) from `mindal events`. */
function collectEvents(): { status: Map<string, string[]>; bars: Map<string, BarItem[][]> } {
  const status = new Map<string, string[]>();
  const bars = new Map<string, BarItem[][]>();
  events = spawn(process.execPath, [CLI, 'events'], { env: core!.env, stdio: ['ignore', 'pipe', 'ignore'] });
  createInterface({ input: events.stdout! }).on('line', (line) => {
    let message: { event: string; data: Session };
    try {
      message = JSON.parse(line) as { event: string; data: Session };
    } catch {
      return; // not an event line
    }
    if (message.event === 'session.status') status.set(message.data.id, [...(status.get(message.data.id) ?? []), message.data.status.state]);
    if (message.event === 'session.bar') bars.set(message.data.id, [...(bars.get(message.data.id) ?? []), message.data.bar]);
  });
  return { status, bars };
}

afterAll(async () => {
  events?.kill();
  if (core) {
    for (const job of started) await stopJob(job);
    // `claude agents` starts a supervisor when none runs: list only while one does. A failure
    // between `claude --bg` and its banner leaves a job not in `started`: find it by its cwd.
    if (startedSupervisor && (await supervisorMaybeRunning())) {
      const listed = await agents();
      if (typeof listed === 'string') console.log(listed);
      else for (const agent of listed) if (liveBackground(agent) && ours(agent.cwd) && !started.includes(agent.id)) await stopJob(agent.id);
    }
    // A supervisor started by `claude --bg` (transient) exits by itself once its sessions stop.
    const deadline = Date.now() + 10_000;
    while (startedSupervisor && Date.now() < deadline && (await supervisorMaybeRunning())) await new Promise((resolve) => setTimeout(resolve, 500));
    if (startedSupervisor && (await supervisorMaybeRunning())) {
      const listed = await agents();
      const others =
        typeof listed === 'string'
          ? [listed]
          : listed.filter((a) => liveBackground(a) && !ours(a.cwd) && !started.includes(a.id)).map((a) => `${a.id} (${a.state ?? a.status ?? '?'})`);
      if (others.length === 0) {
        // `--any`: the supervisor `claude --bg` starts is transient, not an installed service.
        const result = await claude(['daemon', 'stop', '--any']);
        console.log(`claude daemon stop --any: ${(result.stdout + result.stderr).trim()}`);
      } else {
        console.log(`Left the Claude supervisor running: other background sessions are listed, or the list is unreadable: ${others.join(', ')}`);
      }
    } else if (startedSupervisor) {
      console.log('The Claude supervisor this test started has exited.');
    }
    await core.stop();
  }
  if (root) rmSync(root, { recursive: true, force: true });
}, 120_000);

describe.runIf(enabled && posix)('a background Claude session started from an earlier run (real claude, AC7)', () => {
  it('reports its status and bar to the session where it is attached, never to the one that started the supervisor', async (context) => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-rc-')));
    const work = join(root, 'work');
    mkdirSync(work);
    // Sessions run interactive bash with the real HOME: keep their history out of ~/.bash_history.
    const options = { home: homedir(), unset: leaked, env: { HISTFILE: join(root, 'bash_history') } };
    core = await startRunCore(root, options);
    if (await supervisorRunning()) {
      console.log('Skipped: a Claude supervisor already runs (`claude daemon status`); stop background sessions and `claude daemon stop` first.');
      context.skip();
    }
    // Claude's hooks and status line for this core's shim, as `setup claude` writes them.
    const settingsFile = join(root, 'settings.json');
    writeFileSync(settingsFile, JSON.stringify(mergeStatusLine(mergeHooks({}, core.shim), core.shim).settings));

    // Run 1, session A: trust the folder (Claude's prompt, answered once), then start the
    // supervisor with a background session.
    const a = (await cli(['session', 'new', '--workspace', 'default', '--name', 'A', '--cwd', work])).trim();
    await typeLine(a, 'claude --model haiku; echo TRUST""DONE');
    const first = await waitForScreen(a, /(enter to confirm|Claude Code v\d|TRUSTDONE)/i);
    if (/enter to confirm/i.test(first[1]!)) {
      // "No, exit" is selected first: move to "Yes, I trust this folder".
      await cli(['session', 'press', a, 'down']);
      await waitForScreen(a, /❯ Yes, I trust this folder/);
      await cli(['session', 'press', a, 'enter']);
    }
    await waitForScreen(a, /Claude Code v\d[\s\S]*❯/); // the prompt box
    await cli(['session', 'press', a, 'ctrl+c']);
    await waitForScreen(a, /again to exit/i, 10_000);
    await cli(['session', 'press', a, 'ctrl+c']);
    await waitForScreen(a, /TRUSTDONE/);

    // No supervisor ran before (checked above): the one `claude --bg` starts is this test's, from
    // the moment it is typed, so a failure from here on still cleans it up.
    startedSupervisor = true;
    await typeLine(a, `claude --bg --settings '${settingsFile}' --model haiku 'Say the word PONG in lowercase letters, nothing else.'`);
    const job = (await waitForScreen(a, /backgrounded · ([0-9a-f]{8})/))[1]!;
    started.push(job);
    expect(await supervisorRunning()).toBe(true);
    console.log(`background session ${job}`);

    // Run 2 on the same data folder: the supervisor still carries run 1's MINDAL_* of session A.
    await core.stop();
    core = await startRunCore(root, options);
    const { status, bars } = collectEvents();
    const b = (await cli(['session', 'new', '--workspace', 'default', '--name', 'B', '--cwd', work])).trim();
    expect(b).not.toBe(a);
    await typeLine(b, `claude attach ${job}`);
    await waitForScreen(b, /^\s*⏺?\s*pong\s*$/m, 120_000); // the first turn ended
    const before = await session(a);

    await typeLine(b, 'Say the word PING in lowercase letters, nothing else.');
    await waitForScreen(b, /^\s*⏺?\s*ping\s*$/m, 120_000);
    await vi.waitFor(() => expect(status.get(b)).toContain('done'), { timeout: 60_000, interval: 200 });
    console.log(`B's screen:\n${(await read(b)).slice(-2500)}`);
    const seen = status.get(b)!;
    console.log(`B's statuses: ${seen.join(' → ')}; A's: ${(status.get(a) ?? []).join(' → ') || 'none'}`);
    expect(seen).toContain('working');
    expect(seen.indexOf('working')).toBeLessThan(seen.lastIndexOf('done'));
    await vi.waitFor(async () => expect((await session(b)).bar).not.toEqual([]), { timeout: 30_000, interval: 300 });
    console.log(`B's bar: ${JSON.stringify((await session(b)).bar)}`);

    const after = await session(a);
    expect(after.status).toEqual(before.status);
    expect(after.bar).toEqual(before.bar);
    expect(status.get(a) ?? []).toEqual([]);
    expect(bars.get(a) ?? []).toEqual([]);
  });
});

describe.skipIf(enabled && posix)('real claude test', () => {
  it('is skipped without MINDAL_REAL_CLAUDE=1 (macOS/Linux)', () => {
    console.log('Skipped: set MINDAL_REAL_CLAUDE=1 to run the test against the real claude (macOS/Linux).');
  });
});
