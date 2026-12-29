// The scenario of the design: an agent in a Mindal session drives Mindal through `mindal`.
// A fake agent (a bash script run in a session of the bundled run-core, so `mindal` is on its
// PATH and it owns what it creates) creates a workspace and a session, starts a fake "agent"
// script there with `write` + `press enter`, waits for its `done`, reads its output, and checks
// that its next `write` clears the old `done`.
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Session } from '../../src/core/protocol';
import { startRunCore, type RunCore } from '../run-core-process';

const posix = process.platform !== 'win32';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-sc-')));
let core: RunCore;

beforeAll(async () => {
  if (posix) core = await startRunCore(root);
});

afterAll(async () => {
  await core?.stop();
  rmSync(root, { recursive: true, force: true });
});

function script(name: string, lines: string[]): string {
  const path = join(root, name);
  writeFileSync(path, `${lines.join('\n')}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe.runIf(posix)('scenario: a fake agent drives Mindal through the CLI', () => {
  it('creates a session, runs an agent there, waits for done and reads its output', async () => {
    const log = join(root, 'agent.log');
    const child = script('child-agent.sh', [
      'mindal status set "$MINDAL_SESSION_ID" working --msg "thinking"',
      'echo child-is-working',
      'sleep 0.5',
      'echo "child-result: $((6*7))"',
      'mindal status set "$MINDAL_SESSION_ID" done',
    ]);
    const agent = script('fake-agent.sh', [
      'set -u',
      `LOG='${log}'`,
      'step() { echo "$1" >> "$LOG"; }',
      `ws=$(mindal workspace new scenario --cwd '${root}') || step "fail: workspace new"`,
      'step "workspace=$ws"',
      's=$(mindal session new --workspace scenario --name child) || step "fail: session new"',
      'step "session=$s"',
      `mindal session write "$s" 'bash ${child}' || step "fail: write"`,
      'mindal session press "$s" enter || step "fail: press"',
      'step "wait1=$(mindal session wait "$s" --status done,blocked,error,idle --timeout 20)"',
      `mindal session read child --workspace scenario --lines 20 > '${join(root, 'read.txt')}'`,
      `mindal session list --workspace scenario --json > '${join(root, 'list.json')}'`,
      // The next turn: the old `done` no longer satisfies a wait.
      "mindal session write \"$s\" 'echo second-turn'",
      'mindal session wait "$s" --status done --timeout 1 >/dev/null 2>&1; step "wait2-exit=$?"',
      'mindal session press "$s" enter',
      'step finished',
    ]);

    const orchestrator = (await core.cli(['session', 'new', '--workspace', 'default', '--name', 'orchestrator'])).stdout.trim();
    expect(orchestrator).toMatch(/^s_/);
    expect((await core.cli(['session', 'write', orchestrator, `bash ${agent}`])).code).toBe(0);
    expect((await core.cli(['session', 'press', orchestrator, 'enter'])).code).toBe(0);

    await vi.waitFor(
      () => {
        if (!existsSync(log) || !readFileSync(log, 'utf8').includes('finished')) throw new Error('the fake agent has not finished');
      },
      { timeout: 40_000, interval: 200 },
    );
    const steps = readFileSync(log, 'utf8').trim().split('\n');
    expect(steps.filter((s) => s.startsWith('fail'))).toEqual([]);
    expect(steps[0]).toMatch(/^workspace=ws_/);
    expect(steps[1]).toMatch(/^session=s_/);
    expect(steps.slice(2)).toEqual(['wait1=done', 'wait2-exit=1', 'finished']);

    const read = readFileSync(join(root, 'read.txt'), 'utf8');
    expect(read).toContain('child-is-working');
    expect(read).toContain('child-result: 42');

    // The agent's session belongs to the agent's own session and starts locked for the user.
    const [created] = JSON.parse(readFileSync(join(root, 'list.json'), 'utf8')) as Session[];
    expect(created).toMatchObject({ id: steps[1]!.slice('session='.length), name: 'child', owner: orchestrator, userInput: 'locked', status: { state: 'done' } });

    // The second write ran in the child shell; its status was reset by the agent's input.
    const sessions = JSON.parse((await core.cli(['session', 'list', '--workspace', 'scenario', '--json'])).stdout) as Session[];
    expect(sessions[0]!.status.state).toBe('idle');
    await vi.waitFor(async () => expect((await core.cli(['session', 'read', created!.id])).stdout).toContain('second-turn'), { timeout: 10_000 });
  });
});
