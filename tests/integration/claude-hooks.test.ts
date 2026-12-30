// The Claude Code hook commands `mindal setup claude` installs, run as Claude Code runs them
// (`sh -c <command>`): silent and exit 0 in every case, and a `claude` started by another
// `claude` in the session (fake ones: bash under the name `claude`) leaves the status alone.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MindalClient } from '../../src/cli/client';
import { hookCommand, type HookState } from '../../src/cli/setup-claude';
import { writeCliShim } from '../../src/core/cli-shim';
import type { Session } from '../../src/core/protocol';
import { CLI, runProcess, startRunCore, type RunCore } from '../run-core-process';
import { claudeEnv } from '../test-env';

const posix = process.platform !== 'win32';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-hk-')));
let core: RunCore;

beforeAll(async () => {
  if (posix) core = await startRunCore(root);
});

afterAll(async () => {
  await core?.stop();
  rmSync(root, { recursive: true, force: true });
});

/**
 * Runs a hook command like Claude Code does, with `claudeEnv()` (a temp Claude config and home;
 * `MINDAL_APP_PID` stops the parent walk at this test).
 */
function runHook(shim: string, state: HookState, env: Record<string, string>, input?: string) {
  return runProcess('/bin/sh', ['-c', hookCommand(shim, state)], claudeEnv(join(root, 'claude-env'), env), undefined, input);
}

async function sessionStatus(id: string): Promise<string> {
  const result = await core.cli(['session', 'list', '--json']);
  return ((JSON.parse(result.stdout) as Session[]).find((s) => s.id === id)?.status.state) ?? 'missing';
}

async function sessionMsg(id: string): Promise<string | null | undefined> {
  const result = await core.cli(['session', 'list', '--json']);
  return (JSON.parse(result.stdout) as Session[]).find((s) => s.id === id)?.status.msg;
}

async function newSession(args: string[]): Promise<string> {
  const result = await core.cli(['session', 'new', '--workspace', 'default', ...args]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout.trim();
}

async function waitForRead(id: string, needle: string): Promise<void> {
  await vi.waitFor(
    async () => {
      const text = (await core.cli(['session', 'read', id])).stdout;
      if (!text.includes(needle)) throw new Error(`${needle} not in:\n${text}`);
    },
    { timeout: 15_000, interval: 100 },
  );
}

describe.runIf(posix)('Claude Code hook commands', () => {
  it('do nothing, silently, without MINDAL_SESSION_ID', async () => {
    const result = await runHook(join(root, 'missing', 'mindal'), 'working', {});
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('are silent and exit 0 when Mindal is not running', async () => {
    const dataDir = join(root, 'stopped');
    const shim = await writeCliShim({ binDir: join(dataDir, 'bin'), dataDir, runtime: process.execPath, script: CLI });
    const result = await runHook(shim, 'done', { MINDAL_SESSION_ID: 's_abcd' });
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
    // The same CLI call without the hook's wrapping fails with 4: the wrapping is what hides it.
    const bare = await runProcess(shim, ['status', 'set', 's_abcd', 'done', '--hook'], claudeEnv(join(root, 'claude-env')));
    expect(bare.code).toBe(4);
  });

  it('set the status of a live session and stay silent for a closed one', async () => {
    const id = await newSession(['--name', 'hooked']);
    const env = { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: id };
    expect(await runHook(core.shim, 'blocked', env)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionStatus(id)).toBe('blocked');
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
    expect(await runHook(core.shim, 'done', env)).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it("keep the agent's message while working or blocked and clear it on done and idle", async () => {
    const id = await newSession(['--name', 'busy']);
    const env = { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: id };
    const setMsg = async (): Promise<void> => {
      expect((await core.cli(['status', 'set', id, 'working', '--msg', 'running the tests'])).code).toBe(0);
    };
    await setMsg();
    // The PostToolUse hook of the very Bash call that set the message.
    expect(await runHook(core.shim, 'working', env)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionMsg(id)).toBe('running the tests');
    expect(await runHook(core.shim, 'blocked', env)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionStatus(id)).toBe('blocked');
    expect(await sessionMsg(id)).toBe('running the tests');
    // The Stop hook: the turn ended.
    expect(await runHook(core.shim, 'done', env)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionStatus(id)).toBe('done');
    expect(await sessionMsg(id)).toBeNull();

    // The SessionEnd hook.
    await setMsg();
    expect(await runHook(core.shim, 'idle', env)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionStatus(id)).toBe('idle');
    expect(await sessionMsg(id)).toBeNull();

    // A plain status set without --msg clears it, as before.
    await setMsg();
    expect((await core.cli(['status', 'set', id, 'working'])).code).toBe(0);
    expect(await sessionMsg(id)).toBeNull();
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  });

  it('bring the message back after the user opened a blocked session', async () => {
    const id = await newSession(['--name', 'asking']);
    const env = { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: id };
    expect((await core.cli(['status', 'set', id, 'working', '--msg', 'editing the parser'])).code).toBe(0);
    expect(await runHook(core.shim, 'blocked', env)).toEqual({ code: 0, stdout: '', stderr: '' });
    const client = await MindalClient.connect(core.socket);
    try {
      await client.call('session.markSeen', { session: id }); // the user answers the prompt
    } finally {
      client.close();
    }
    expect(await sessionStatus(id)).toBe('idle');
    expect(await sessionMsg(id)).toBeNull();
    expect(await runHook(core.shim, 'working', env)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionStatus(id)).toBe('working');
    expect(await sessionMsg(id)).toBe('editing the parser');
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  });

  it('clear the message on a new prompt (UserPromptSubmit) and keep it after a tool (PostToolUse)', async () => {
    const id = await newSession(['--name', 'turns']);
    const env = { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: id };
    const hookJson = (event: string) => JSON.stringify({ session_id: '9cb27d19-0cfd-4a2b-8c3d-1234567890ab', hook_event_name: event });
    expect((await core.cli(['status', 'set', id, 'working', '--msg', 'running the tests'])).code).toBe(0);
    expect(await runHook(core.shim, 'working', env, hookJson('PostToolUse'))).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionMsg(id)).toBe('running the tests');
    // The turn was stopped with Esc (no Stop hook): the next prompt starts without the old message.
    expect(await runHook(core.shim, 'working', env, hookJson('UserPromptSubmit'))).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionStatus(id)).toBe('working');
    expect(await sessionMsg(id)).toBeNull();

    // A message kept aside by the user opening a blocked session (then denying the prompt) is dropped too.
    expect((await core.cli(['status', 'set', id, 'working', '--msg', 'editing the parser'])).code).toBe(0);
    expect(await runHook(core.shim, 'blocked', env, hookJson('PermissionRequest'))).toEqual({ code: 0, stdout: '', stderr: '' });
    const client = await MindalClient.connect(core.socket);
    try {
      await client.call('session.markSeen', { session: id });
    } finally {
      client.close();
    }
    expect(await runHook(core.shim, 'working', env, hookJson('UserPromptSubmit'))).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionMsg(id)).toBeNull();
    expect(await runHook(core.shim, 'working', env, hookJson('PostToolUse'))).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await sessionMsg(id)).toBeNull();
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  });

  it("ignore a claude started by another claude in the session", async () => {
    const dir = join(root, 'fake');
    mkdirSync(dir);
    const claude = join(dir, 'claude');
    symlinkSync('/bin/bash', claude); // `ps` shows the process as …/claude
    const script = (name: string, lines: string[]): string => {
      const path = join(dir, name);
      writeFileSync(path, `${lines.join('\n')}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    // Claude Code runs each hook command with `sh -c`; these scripts stand in for that shell.
    const hook = (state: HookState): string => script(`hook-${state}.sh`, [hookCommand(core.shim, state)]);
    const inner = script('inner.sh', [`/bin/sh ${hook('done')}`, 'echo inner-done']);
    script('outer.sh', [
      `/bin/sh ${hook('working')}`,
      // The outer agent's Bash tool runs another claude, whose Stop hook reports done. The tool's
      // shell stays between the two (a compound command, as the Bash tool runs it; a claude that
      // starts claude directly counts as one).
      `/bin/sh -c '${claude} ${inner}; true'`,
      'echo inner-finished',
      'read -r line',
      `/bin/sh ${hook('blocked')}`,
      'echo outer-finished',
      'sleep 60',
    ]);
    const id = await newSession(['--name', 'nested', '--exec', `${claude} ${join(dir, 'outer.sh')}`]);
    await waitForRead(id, 'inner-finished');
    expect(await sessionStatus(id)).toBe('working');

    // The outer claude's own hook still reports.
    expect((await core.cli(['session', 'press', id, 'enter'])).code).toBe(0);
    const wait = await core.cli(['session', 'wait', id, '--status', 'blocked,done', '--timeout', '15']);
    expect(wait).toMatchObject({ code: 0, stdout: 'blocked\n' });
    await waitForRead(id, 'outer-finished');
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  });
});
