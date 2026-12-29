// Opt-in test against the real `claude` (`MINDAL_REAL_CLAUDE=1 npm run test:real-claude`): the
// status Claude Code states to the terminal (OSC 7501) in the cases its hooks miss. A turn stopped
// with Esc and a denied permission prompt give `idle` before the next prompt; an approved command
// gives `working` while it still runs, then `done`.
//
// Runs with the real Claude login, config and `HOME` under the rules of `background.test.ts`: no
// inherited `MINDAL_*`, `CLAUDECODE`, `CLAUDE_CODE_*` or `CLAUDE_CONFIG_DIR`, Mindal's hooks from
// `--settings` (a temp file naming this core's shim), never from `settings.json`. The user's own
// settings are left out (`--setting-sources`): their hooks could report to this core too, and
// their permission rules could answer the prompts. Costs three Haiku turns. Leaves a trust entry
// for its temp folder in `~/.claude.json` and the session's transcript in `~/.claude/projects`.
//
// Skipped (with the reason printed) unless `MINDAL_REAL_CLAUDE=1`, off macOS/Linux, or while a
// Claude supervisor runs. It starts no background session: the end of run-core ends its `claude`.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mergeHooks } from '../../src/cli/setup-claude';
import type { Session } from '../../src/core/protocol';
import { runProcess, startRunCore, type RunCore } from '../run-core-process';
import { enabled, leaked, posix, supervisorRuns } from './helpers';

let core: RunCore | undefined;
let root = '';
/** The session `claude` runs in. */
let id = '';

async function cli(args: string[]): Promise<string> {
  const result = await core!.cli(args);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout;
}

const read = () => cli(['session', 'read', id]);
const press = (key: string) => cli(['session', 'press', id, key]);

async function status(): Promise<Session['status']> {
  const sessions = JSON.parse(await cli(['session', 'list', '--json'])) as Session[];
  return sessions.find((session) => session.id === id)!.status;
}

/** Waits as an orchestrating agent does; returns the status reached. */
async function wait(statuses: string): Promise<string> {
  const result = await core!.cli(['session', 'wait', id, '--status', statuses, '--timeout', '90']);
  if (result.code !== 0) throw new Error(`no ${statuses}: ${result.stderr}\n${(await read()).slice(-3000)}`);
  return result.stdout.trim();
}

/** The two waits of `mindal skill show`: for a turn, and after `blocked`. */
const TURN = 'done,blocked,error,idle';
const ANSWERED = 'working,done,error,idle';

async function waitForScreen(pattern: RegExp, timeout = 60_000): Promise<string> {
  return vi.waitFor(
    async () => {
      const text = await read();
      if (!pattern.test(text)) throw new Error(`${pattern} not in:\n${text.slice(-3000)}`);
      return text;
    },
    { timeout, interval: 150 },
  );
}

/** Types `text`, waits until it is on the screen (whitespace ignored: lines wrap), then presses Enter. */
async function typeLine(text: string): Promise<void> {
  const squeeze = (value: string) => value.replace(/\s+/g, '');
  const count = async () => squeeze(await read()).split(squeeze(text)).length;
  const before = await count();
  await cli(['session', 'write', id, text]);
  await vi.waitFor(async () => expect(await count()).toBeGreaterThan(before), { timeout: 10_000, interval: 100 });
  await press('enter');
}

afterAll(async () => {
  await core?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe.runIf(enabled && posix)('the status Claude Code states (real claude)', () => {
  it('is idle after Esc and after a denied prompt, working while an approved command runs, then done', async (context) => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-rc-')));
    const work = join(root, 'work');
    mkdirSync(work);
    core = await startRunCore(root, { home: homedir(), unset: leaked, env: { HISTFILE: join(root, 'bash_history') } });
    const { MINDAL_DATA_DIR: _dataDir, ...env } = core.env;
    if (supervisorRuns(await runProcess('claude', ['daemon', 'status'], env, root))) {
      console.log('Skipped: a Claude supervisor already runs (`claude daemon status`); stop background sessions and `claude daemon stop` first.');
      context.skip();
    }
    const settingsFile = join(root, 'settings.json');
    writeFileSync(settingsFile, JSON.stringify(mergeHooks({}, core.shim)));

    id = (await cli(['session', 'new', '--workspace', 'default', '--name', 'claude', '--cwd', work])).trim();
    await typeLine(`claude --model haiku --permission-mode default --setting-sources project,local --settings '${settingsFile}'`);
    if (/enter to confirm/i.test(await waitForScreen(/enter to confirm|Claude Code v\d/i))) {
      // Claude's folder trust question, "No, exit" selected first.
      expect((await status()).state).toBe('blocked');
      await press('down');
      await waitForScreen(/❯ Yes, I trust this folder/);
      await press('enter');
    }
    await waitForScreen(/Claude Code v\d[\s\S]*❯/); // the prompt box

    // Esc while Claude answers. No Stop hook runs then.
    await typeLine('Write a 600 word essay about rivers. No tools.');
    await waitForScreen(/^\s*⏺ \S/m);
    expect((await status()).state).toBe('working');
    await press('esc');
    expect(await wait(TURN)).toBe('idle');
    expect(await status()).toMatchObject({ state: 'idle', msg: null });

    // Esc at a permission prompt. The key itself already shows `idle`; `wait` returns for Claude's.
    await typeLine('Run this exact bash command: touch denied.txt');
    expect(await wait(TURN)).toBe('blocked');
    await waitForScreen(/❯ (1\. )?Yes/);
    await press('esc');
    expect(await wait(ANSWERED)).toBe('idle');
    expect((await status()).state).toBe('idle');
    expect(existsSync(join(work, 'denied.txt'))).toBe(false);

    // The approval of a long command: no hook runs until it ends.
    await typeLine('Run this exact bash command: touch started.txt && sleep 8 && touch ended.txt');
    expect(await wait(TURN)).toBe('blocked');
    await waitForScreen(/❯ (1\. )?Yes/);
    await press('enter');
    expect(await wait(ANSWERED)).toBe('working');
    await vi.waitFor(() => expect(existsSync(join(work, 'started.txt'))).toBe(true), { timeout: 10_000, interval: 50 });
    expect((await status()).state).toBe('working');
    expect(existsSync(join(work, 'ended.txt')), 'the command still runs').toBe(false);
    expect(await wait(TURN)).toBe('done');
    expect(existsSync(join(work, 'ended.txt'))).toBe(true);
    console.log(`The screen at the end:\n${(await read()).slice(-2500)}`);
  });
});

describe.skipIf(enabled && posix)('real claude test of the statuses', () => {
  it('is skipped without MINDAL_REAL_CLAUDE=1 (macOS/Linux)', () => {
    console.log('Skipped: set MINDAL_REAL_CLAUDE=1 to run the test against the real claude (macOS/Linux).');
  });
});
