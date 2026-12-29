// Reports of Claude Code hooks and status lines that do not come from the session they name: a
// stale run (a supervisor started before Mindal restarted) and a Claude session under Claude's
// background supervisor (`CLAUDE_JOB_DIR`), routed to the sessions that run `claude attach <ref>`.
// The hook and status line commands `mindal setup claude` writes run as Claude Code runs them
// (`sh -c <command>`, JSON on stdin) with `claudeEnv()`, against the bundled run-core; the attach
// clients are fake (a Node script named `claude`, run as `claude attach <ref>` in a real shell).
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hookCommand, statusLineCommand, type HookState } from '../../src/cli/setup-claude';
import type { BarItem, Session } from '../../src/core/protocol';
import { runProcess, startRunCore, type RunCore } from '../run-core-process';
import { claudeEnv } from '../test-env';

const posix = process.platform !== 'win32';
const UUID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
const JOB = '9cb27d19';
const OTHER_UUID = 'aaaaaaaa-0cfd-4a2b-8c3d-1234567890ab';
const STALE_RUN = '0000000000000000';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-bg-')));
const fakeClaude = join(root, 'fake', 'claude');
const SILENT = { code: 0, stdout: '', stderr: '' };
let core: RunCore;
let counter = 0;

beforeAll(async () => {
  if (!posix) return;
  mkdirSync(join(root, 'fake'));
  // Runs until a line arrives on its stdin (`state=…` is stated instead, OSC 7501); `ps` shows
  // `<node> <root>/fake/claude attach <ref>`.
  writeFileSync(
    fakeClaude,
    `#!${process.execPath}\nprocess.stdout.write('FAKE-ATTACH ' + process.argv.slice(2).join(' ') + '\\n');\nprocess.stdin.on('data', (line) => {
  if (!String(line).startsWith('state=')) process.exit(0);
  process.stdout.write('\\x1b]7501;' + String(line).trim() + ':app=claude-code\\x07STATED ' + String(line));
});\n`,
  );
  chmodSync(fakeClaude, 0o755);
  core = await startRunCore(root);
});

afterAll(async () => {
  await core?.stop();
  rmSync(root, { recursive: true, force: true });
});

async function newSession(name: string): Promise<string> {
  const result = await core.cli(['session', 'new', '--workspace', 'default', '--name', name]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout.trim();
}

/**
 * Runs a command line in the shell of `id`: the text, then Enter as a separate key (bash 5 turns
 * bracketed paste on, so a newline inside a write stays text on the command line).
 */
async function runLine(id: string, text: string): Promise<void> {
  expect((await core.cli(['session', 'write', id, text])).code).toBe(0);
  expect((await core.cli(['session', 'press', id, 'enter'])).code).toBe(0);
}

async function waitForRead(id: string, needle: string): Promise<string> {
  let text = '';
  await vi.waitFor(
    async () => {
      text = (await core.cli(['session', 'read', id])).stdout;
      if (!text.includes(needle)) throw new Error(`${needle} not in:\n${text}`);
    },
    { timeout: 15_000, interval: 100 },
  );
  return text;
}

async function session(id: string): Promise<Session> {
  const result = await core.cli(['session', 'list', '--json']);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  const found = (JSON.parse(result.stdout) as Session[]).find((s) => s.id === id);
  expect(found, `session ${id}`).toBeDefined();
  return found!;
}
const status = async (id: string) => (await session(id)).status.state;
const bar = async (id: string): Promise<BarItem[]> => (await session(id)).bar;

/** The run id this core gives its sessions. */
async function currentRunId(): Promise<string> {
  const id = await newSession(`run-${++counter}`);
  await runLine(id, 'echo RUN=$MINDAL_RUN_ID');
  // The command line holds `RUN=` too: wait for the echoed value itself.
  let runId: string | undefined;
  await vi.waitFor(
    async () => {
      runId = /RUN=([0-9a-f]{16})/.exec((await core.cli(['session', 'read', id])).stdout)?.[1];
      expect(runId).toBeDefined();
    },
    { timeout: 15_000, interval: 100 },
  );
  await core.cli(['session', 'close', id]);
  return runId!;
}

/**
 * A Claude process's environment as a supervisor gives it: the Mindal variables of the shell that
 * started it (`session`, maybe of another run), `MINDAL_APP_PID` of that Mindal (here run-core's:
 * this test process is not an ancestor, so the nested-claude walk ends outside it), and for a
 * background session `CLAUDE_JOB_DIR`.
 */
function claudeProcessEnv(sessionId: string, extra: Record<string, string>): Record<string, string> {
  return claudeEnv(join(root, `c${++counter}`), {
    MINDAL_SOCKET: core.socket,
    MINDAL_SESSION_ID: sessionId,
    MINDAL_APP_PID: String(core.pid),
    ...extra,
  });
}

const backgroundEnv = (sessionId: string, extra: Record<string, string> = {}) =>
  claudeProcessEnv(sessionId, { CLAUDE_JOB_DIR: join(root, 'claude', 'jobs', JOB), MINDAL_RUN_ID: STALE_RUN, ...extra });

function hook(env: Record<string, string>, state: HookState, input: unknown) {
  return runProcess('/bin/sh', ['-c', hookCommand(core.shim, state)], env, root, JSON.stringify(input));
}

function statusLine(env: Record<string, string>, input: unknown) {
  return runProcess('/bin/sh', ['-c', statusLineCommand(core.shim)], env, root, JSON.stringify(input));
}

const statusLineJson = (sessionId: string) => ({ session_id: sessionId, model: { display_name: 'Haiku' }, cost: { total_cost_usd: 0.5 } });

/** Starts a fake `claude attach <ref>` in `id` and waits until it runs. */
async function attach(id: string, ref: string): Promise<void> {
  await runLine(id, `${fakeClaude} attach ${ref}`);
  await waitForRead(id, `FAKE-ATTACH attach ${ref}`);
}

/** Ends the fake attach client in `id`. */
async function detach(id: string): Promise<void> {
  expect((await core.cli(['session', 'write', id, 'q\n'])).code).toBe(0);
}

describe.runIf(posix)('reports of a stale run (AC2)', () => {
  it('change nothing with a stale run id, and work as before with the current one', async () => {
    const id = await newSession('stale');
    const runId = await currentRunId();
    // The current run's session process: MINDAL_APP_PID is this test, so the guard lets it through.
    const current = claudeEnv(join(root, `c${++counter}`), { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: id, MINDAL_RUN_ID: runId });
    const stale = { ...current, MINDAL_RUN_ID: STALE_RUN };

    expect(await hook(stale, 'working', { session_id: UUID, hook_event_name: 'UserPromptSubmit' })).toEqual(SILENT);
    expect(await statusLine(stale, statusLineJson(UUID))).toEqual(SILENT);
    expect(await status(id)).toBe('idle');
    expect(await bar(id)).toEqual([]);

    expect(await hook(current, 'working', { session_id: UUID })).toEqual(SILENT);
    expect(await status(id)).toBe('working');
    expect(await statusLine(current, statusLineJson(UUID))).toEqual(SILENT);
    expect(await bar(id)).not.toEqual([]);
    // A stale SessionEnd neither sets idle nor clears the bar.
    expect(await hook(stale, 'idle', { session_id: UUID, reason: 'other' })).toEqual(SILENT);
    expect(await status(id)).toBe('working');
    expect(await bar(id)).not.toEqual([]);
  });
});

describe.runIf(posix)('reports of a background Claude session (AC3, AC4, AC9)', () => {
  it('go to the sessions attached to it, by job id, UUID or prefix, and nowhere else', async () => {
    const named = await newSession('named'); // the supervisor's shell: its id is in the env
    const attached = await newSession('attached');
    const other = await newSession('other');
    const prefixed = await newSession('prefixed');
    // The supervisor's MINDAL_SOCKET is dead (an earlier run): the shim's data folder finds the core.
    const env = backgroundEnv(named, { MINDAL_SOCKET: join(root, 'gone.sock') });

    // Not attached anywhere: nothing changes.
    expect(await hook(env, 'working', { session_id: UUID })).toEqual(SILENT);
    expect(await statusLine(env, statusLineJson(UUID))).toEqual(SILENT);
    for (const id of [named, attached, other, prefixed]) {
      expect(await status(id)).toBe('idle');
      expect(await bar(id)).toEqual([]);
    }

    await attach(attached, JOB);
    await attach(other, 'aaaaaaaa');
    await vi.waitFor(
      async () => {
        expect(await hook(env, 'working', { session_id: UUID })).toEqual(SILENT);
        expect(await status(attached)).toBe('working');
      },
      { timeout: 10_000, interval: 200 },
    );
    expect(await statusLine(env, statusLineJson(UUID))).toEqual(SILENT);
    expect(await bar(attached)).not.toEqual([]);
    for (const id of [named, other, prefixed]) {
      expect(await status(id)).toBe('idle');
      expect(await bar(id)).toEqual([]);
    }

    // By an upper-case UUID prefix and by the full UUID, in a second session.
    await attach(prefixed, UUID.slice(0, 13).toUpperCase());
    await vi.waitFor(
      async () => {
        expect(await hook(env, 'blocked', { session_id: UUID })).toEqual(SILENT);
        expect(await status(prefixed)).toBe('blocked');
      },
      { timeout: 10_000, interval: 200 },
    );
    expect(await status(attached)).toBe('blocked');
    // The client ends: the session goes back to idle (R9), the other attached one stays.
    await detach(prefixed);
    await vi.waitFor(async () => expect(await status(prefixed)).toBe('idle'), { timeout: 10_000, interval: 100 });
    expect(await status(attached)).toBe('blocked');
    await attach(prefixed, UUID);
    await vi.waitFor(
      async () => {
        expect(await hook(env, 'done', { session_id: UUID })).toEqual(SILENT);
        expect(await status(prefixed)).toBe('done');
      },
      { timeout: 10_000, interval: 200 },
    );
    expect(await status(attached)).toBe('done');
    expect(await status(named)).toBe('idle');
    expect(await status(other)).toBe('idle');

    for (const id of [attached, other, prefixed]) await detach(id);
  }, 90_000);

  it('do not route a nested claude started inside a background session (AC4)', async () => {
    const named = await newSession('nested-named');
    const attached = await newSession('nested-attached');
    await attach(attached, JOB);
    const env = backgroundEnv(named);
    await vi.waitFor(
      async () => {
        expect(await hook(env, 'working', { session_id: UUID })).toEqual(SILENT);
        expect(await status(attached)).toBe('working');
      },
      { timeout: 10_000, interval: 200 },
    );
    // The nested claude inherits CLAUDE_JOB_DIR but has its own session id.
    expect(await hook(env, 'done', { session_id: OTHER_UUID })).toEqual(SILENT);
    expect(await statusLine(env, statusLineJson(OTHER_UUID))).toEqual(SILENT);
    // Also with the current run id: CLAUDE_JOB_DIR without its own job id, so the routing drops it
    // before the guard runs.
    const current = backgroundEnv(named, { MINDAL_RUN_ID: await currentRunId() });
    expect(await hook(current, 'done', { session_id: OTHER_UUID })).toEqual(SILENT);
    expect(await status(attached)).toBe('working');
    expect(await bar(attached)).toEqual([]);
    expect(await status(named)).toBe('idle');
    expect(await bar(named)).toEqual([]);
    await detach(attached);
  }, 60_000);

  it('change nothing that contradicts what the attach client states', async () => {
    const attached = await newSession('stating');
    await attach(attached, JOB);
    const env = backgroundEnv(attached);
    const states = async (state: string): Promise<void> => {
      expect((await core.cli(['session', 'write', attached, `state=${state}\n`])).code).toBe(0);
      await waitForRead(attached, `STATED state=${state}`);
    };
    // Nothing is stated yet: the hook applies once the attach client is found.
    await vi.waitFor(
      async () => {
        expect(await hook(env, 'blocked', { session_id: UUID })).toEqual(SILENT);
        expect(await status(attached)).toBe('blocked');
      },
      { timeout: 10_000, interval: 200 },
    );
    await states('working');
    expect(await status(attached)).toBe('working');
    for (const state of ['blocked', 'done', 'idle'] as const) {
      expect(await hook(env, state, { session_id: UUID, reason: 'clear' })).toEqual(SILENT);
      expect(await status(attached), state).toBe('working');
    }
    await states('idle');
    expect(await hook(env, 'working', { session_id: UUID })).toEqual(SILENT);
    expect(await status(attached)).toBe('idle');
    await detach(attached);
  }, 60_000);

  it('reset the session to idle with an empty bar when its attach client ends (AC9)', async () => {
    const named = await newSession('detach-named');
    const attached = await newSession('detach-attached');
    await attach(attached, JOB);
    const env = backgroundEnv(named);
    await vi.waitFor(
      async () => {
        expect(await hook(env, 'working', { session_id: UUID })).toEqual(SILENT);
        expect(await status(attached)).toBe('working');
      },
      { timeout: 10_000, interval: 200 },
    );
    expect(await statusLine(env, statusLineJson(UUID))).toEqual(SILENT);
    expect(await bar(attached)).not.toEqual([]);

    await detach(attached);
    await vi.waitFor(async () => expect(await status(attached)).toBe('idle'), { timeout: 10_000, interval: 100 });
    expect(await bar(attached)).toEqual([]);
    // A report after the client ended changes nothing: `session.route` finds no running command.
    // (A report routed just before the end and applied after it is dropped by the core: unit test
    // "goes back to idle … a late routed report changes nothing" in session-route.test.ts.)
    expect(await hook(env, 'working', { session_id: UUID })).toEqual(SILENT);
    expect(await statusLine(env, statusLineJson(UUID))).toEqual(SILENT);
    expect(await status(attached)).toBe('idle');
    expect(await bar(attached)).toEqual([]);
    expect(await status(named)).toBe('idle');
  }, 60_000);
});
