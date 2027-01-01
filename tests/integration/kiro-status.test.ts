// `mindal session wait` on a program that states its status as Kiro CLI does (OSC 7501,
// `app=kiro-cli`; the order of its reports is measured, docs/plans/2027-01-01-kiro-status.md), over
// the bundled run-core and CLI. Never the real kiro-cli.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Session } from '../../src/core/protocol';
import { startRunCore, type RunCore } from '../run-core-process';
import { StatingAgent } from '../stating-agent';

const posix = process.platform !== 'win32';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-kiro-')));
let core: RunCore;

beforeAll(async () => {
  if (posix) core = await startRunCore(root);
});
afterAll(async () => {
  await core?.stop();
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(posix)('session wait on a program that states as Kiro does', () => {
  const wait = (id: string, statuses = 'done,blocked,error,idle', timeout = '30') =>
    core.cli(['session', 'wait', id, '--status', statuses, '--timeout', timeout]);
  const listed = async (id: string) => {
    const { stdout } = await core.cli(['session', 'list', '--json']);
    return (JSON.parse(stdout) as Session[]).find((session) => session.id === id)!.status.state;
  };

  it('returns blocked at a prompt, done at the end of the turn, and idle after Esc', async () => {
    const agent = await StatingAgent.start(core, root, 'kiro-cli');
    const { id } = agent;
    // The `idle` of the start, which Mindal has read here, is no news.
    await agent.state('idle');
    expect((await wait(id, 'done,blocked,error,idle', '1')).code).toBe(1);
    const asked = wait(id);
    await agent.state('working', 'blocked:kind=permission');
    expect(await asked).toMatchObject({ code: 0, stdout: 'blocked\n' });
    expect(await listed(id)).toBe('blocked');

    // Allowed, or "Deny once": the turn goes on.
    await agent.state('working');
    const finished = wait(id);
    await agent.state('done');
    expect(await finished).toMatchObject({ code: 0, stdout: 'done\n' });
    expect(await listed(id)).toBe('done');

    await agent.state('working');
    const stopped = wait(id);
    await agent.state('idle');
    expect(await stopped).toMatchObject({ code: 0, stdout: 'idle\n' });

    // Esc at the prompt.
    await agent.state('working', 'blocked:kind=permission');
    const denied = wait(id, 'working,done,error,idle');
    await agent.state('idle');
    expect(await denied).toMatchObject({ code: 0, stdout: 'idle\n' });
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  }, 60_000);
});
