// `session.route` over the bundled run-core and the real process table: fake `claude attach`
// clients (a Node script named `claude`, run by its path as `claude attach <ref>`) in real
// session shells.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MindalClient } from '../../src/cli/client';
import { startRunCore, type RunCore } from '../run-core-process';

const posix = process.platform !== 'win32';
const UUID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
const JOB = '9cb27d19';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-rt-')));
const fakeClaude = join(root, 'fake', 'claude');
let core: RunCore;
let client: MindalClient;

beforeAll(async () => {
  if (!posix) return;
  mkdirSync(join(root, 'fake'));
  // Runs until a line arrives on its stdin; `ps` shows `<node> <root>/fake/claude attach <ref>`.
  writeFileSync(
    fakeClaude,
    `#!${process.execPath}\nprocess.stdout.write('FAKE-ATTACH ' + process.argv.slice(2).join(' ') + '\\n');\nprocess.stdin.on('data', () => process.exit(0));\n`,
  );
  chmodSync(fakeClaude, 0o755);
  core = await startRunCore(root);
  client = await MindalClient.connect(core.socket);
});

afterAll(async () => {
  client?.close();
  await core?.stop();
  rmSync(root, { recursive: true, force: true });
});

async function newSession(name: string): Promise<string> {
  const result = await core.cli(['session', 'new', '--workspace', 'default', '--name', name]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout.trim();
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

const route = (params: Record<string, unknown>) => client.call('session.route', params) as Promise<{ sessions: string[] }>;

describe.runIf(posix)('session.route (run-core, real process table)', () => {
  it('routes a stale run id nowhere and the current one to its session', async () => {
    const id = await newSession('plain');
    await core.cli(['session', 'write', id, 'echo RUN=$MINDAL_RUN_ID\n']);
    const text = await waitForRead(id, 'RUN=');
    const runId = /RUN=([0-9a-f]{16})/.exec(text)?.[1];
    expect(runId).toBeDefined();
    expect(await route({ session: id, runId })).toEqual({ sessions: [id] });
    expect(await route({ session: id })).toEqual({ sessions: [id] });
    expect(await route({ session: id, runId: '0000000000000000' })).toEqual({ sessions: [] });
  });

  it('routes a background report to the session with the attach client, by job id, UUID and prefix, until it ends', async () => {
    const attached = await newSession('attached');
    const other = await newSession('other');
    const prefixed = await newSession('prefixed');
    const params = { background: true, claudeSession: UUID, jobId: JOB, session: other };
    expect(await route(params)).toEqual({ sessions: [] });

    await core.cli(['session', 'write', attached, `${fakeClaude} attach ${JOB}\n`]);
    await waitForRead(attached, `FAKE-ATTACH attach ${JOB}`);
    await vi.waitFor(async () => expect(await route(params)).toEqual({ sessions: [attached] }), { timeout: 10_000, interval: 200 });
    expect(await route({ background: true, jobId: JOB })).toEqual({ sessions: [attached] });
    expect(await route({ background: true, claudeSession: 'aaaaaaaa-0000-0000-0000-000000000000', jobId: 'aaaaaaaa' })).toEqual({ sessions: [] });

    await core.cli(['session', 'write', prefixed, `${fakeClaude} attach ${UUID.slice(0, 13).toUpperCase()}\n`]);
    await waitForRead(prefixed, 'FAKE-ATTACH attach 9CB27D19-0CF');
    await vi.waitFor(async () => expect(await route(params)).toEqual({ sessions: [attached, prefixed] }), { timeout: 10_000, interval: 200 });
    await core.cli(['session', 'write', prefixed, 'q\n']); // the client ends
    await vi.waitFor(async () => expect(await route(params)).toEqual({ sessions: [attached] }), { timeout: 10_000, interval: 100 });
    await core.cli(['session', 'write', prefixed, `${fakeClaude} attach ${UUID}\n`]);
    await waitForRead(prefixed, `FAKE-ATTACH attach ${UUID}`);
    await vi.waitFor(async () => expect(await route({ background: true, claudeSession: UUID })).toEqual({ sessions: [attached, prefixed] }), {
      timeout: 10_000,
      interval: 200,
    });

    // The client ends: the session no longer gets the reports, even from a cached process table.
    await core.cli(['session', 'write', attached, 'q\n']);
    await vi.waitFor(async () => expect(await route(params)).toEqual({ sessions: [prefixed] }), { timeout: 10_000, interval: 100 });
    await core.cli(['session', 'write', prefixed, 'q\n']);
    await vi.waitFor(async () => expect(await route(params)).toEqual({ sessions: [] }), { timeout: 10_000, interval: 100 });
  }, 60_000);
});
