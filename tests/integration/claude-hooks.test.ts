// The Claude Code hook commands `mindal setup claude` installs, run as Claude Code runs them
// (`sh -c <command>`): silent and exit 0 in every case, and a `claude` started by another
// `claude` in the session (fake ones: bash under the name `claude`) leaves the status alone.
// The status line command, fed Claude Code's status line JSON, reports the usage limits.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hookCommand, statusLineCommand, type HookState } from '../../src/cli/setup-claude';
import { writeCliShim } from '../../src/core/cli-shim';
import type { Session, Usage } from '../../src/core/protocol';
import { CLI, runProcess, startRunCore, type RunCore } from '../run-core-process';
import { sanitizedEnv } from '../test-env';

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

/** Runs a hook command like Claude Code does; `MINDAL_APP_PID` stops the parent walk at this test. */
function runHook(shim: string, state: HookState, env: Record<string, string>) {
  return runProcess('/bin/sh', ['-c', hookCommand(shim, state)], { ...sanitizedEnv(), MINDAL_APP_PID: String(process.pid), ...env });
}

async function sessionStatus(id: string): Promise<string> {
  const result = await core.cli(['session', 'list', '--json']);
  return ((JSON.parse(result.stdout) as Session[]).find((s) => s.id === id)?.status.state) ?? 'missing';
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
    const shim = writeCliShim({ binDir: join(dataDir, 'bin'), dataDir, runtime: process.execPath, script: CLI });
    const result = await runHook(shim, 'done', { MINDAL_SESSION_ID: 's_abcd' });
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
    // The same CLI call without the hook's wrapping fails with 4: the wrapping is what hides it.
    const bare = await runProcess(shim, ['status', 'set', 's_abcd', 'done', '--hook'], { ...sanitizedEnv(), MINDAL_APP_PID: String(process.pid) });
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

describe.runIf(posix)('the Claude Code status line command', () => {
  const run = (shim: string, json: unknown) =>
    runProcess('/bin/sh', ['-c', statusLineCommand(shim)], sanitizedEnv(), root, typeof json === 'string' ? json : JSON.stringify(json));
  const usage = async (): Promise<Usage> => JSON.parse((await core.cli(['usage', 'show', '--json'])).stdout) as Usage;

  it('reports rate_limits to Mindal, from any folder and outside a session, and prints nothing', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const input = {
      session_id: 'abc',
      model: { id: 'claude-opus-5-5', display_name: 'Opus' },
      rate_limits: { five_hour: { used_percentage: 23.5, resets_at: resetsAt }, seven_day: { used_percentage: 41.2, resets_at: resetsAt + 86_400 } },
    };
    expect(await run(core.shim, input)).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await usage()).toMatchObject({
      fiveHour: { usedPercentage: 23.5, resetsAt },
      sevenDay: { usedPercentage: 41.2, resetsAt: resetsAt + 86_400 },
      at: expect.any(Number),
    });
    const plain = (await core.cli(['usage', 'show'])).stdout;
    expect(plain).toMatch(/^5h    24% used  resets in (59m \d+s|1h 0m) /);
    expect(plain).toMatch(/\nWeek  41% used  resets in 1d (0|1)h /);
  });

  it('is silent and exits 0 without rate_limits, with bad input and when Mindal is not running', async () => {
    expect(await run(core.shim, { model: { id: 'x' } })).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await run(core.shim, 'not json')).toEqual({ code: 0, stdout: '', stderr: '' });
    const dataDir = join(root, 'usage-stopped');
    mkdirSync(dataDir);
    const shim = writeCliShim({ binDir: join(dataDir, 'bin'), dataDir, runtime: process.execPath, script: CLI });
    expect(await run(shim, { rate_limits: { five_hour: { used_percentage: 1, resets_at: 2_000_000_000 } } })).toEqual({ code: 0, stdout: '', stderr: '' });
  });
});
