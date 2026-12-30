// Claude Code feeding the session bar: the status line command `mindal setup claude` installs
// (`bar report`) and the SessionEnd hook (`status set idle --hook`), run as Claude Code runs them
// (`sh -c <command>`, JSON on stdin) against the bundled run-core. Every process gets
// `claudeEnv()`: a temp CLAUDE_CONFIG_DIR with the test's `.claude.json`, a temp HOME and no API
// key, so the developer's real Claude setup is never read.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { feedingStatusLineCommand, hookCommand, statusLineCommand } from '../../src/cli/setup-claude';
import { writeCliShim } from '../../src/core/cli-shim';
import { startCore } from '../../src/core/core';
import type { BarItem, Session } from '../../src/core/protocol';
import { hostBackend } from '../host-process';
import { CLI, runProcess, startRunCore, type RunCore } from '../run-core-process';
import { claudeEnv, sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-br-')));
let core: RunCore;
let counter = 0;

beforeAll(async () => {
  if (posix) core = await startRunCore(root);
});

afterAll(async () => {
  await core?.stop();
  rmSync(root, { recursive: true, force: true });
});

const MAX_5X = { oauthAccount: { organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_5x', hasExtraUsageEnabled: false } };

/** A status line JSON with limits: 30 % of the 5-hour limit used, 10 % of the week. */
function withLimits(now = Math.floor(Date.now() / 1000)) {
  return {
    model: { display_name: 'Opus' },
    cost: { total_cost_usd: 4.2 },
    rate_limits: {
      five_hour: { used_percentage: 30, resets_at: now + 2 * 3600 + 15 * 60 + 30 },
      seven_day: { used_percentage: 10, resets_at: now + 3 * 86400 + 4 * 3600 + 30 * 60 },
    },
  };
}

/** A fresh Claude environment (its own config folder) for a session of this core. */
function env(session: string | null, claudeJson?: unknown, extra: Record<string, string> = {}): Record<string, string> {
  const ids: Record<string, string> = session === null ? {} : { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: session };
  return claudeEnv(join(root, `c${++counter}`), { ...ids, ...extra }, claudeJson);
}

/** Runs Mindal's status line command as Claude Code runs it, with `statusLine` on stdin. */
function statusLine(environment: Record<string, string>, json: unknown) {
  return runProcess('/bin/sh', ['-c', statusLineCommand(core.shim)], environment, root, JSON.stringify(json));
}

/** Runs the SessionEnd hook as Claude Code runs it; `input` is the hook's JSON (stdin closed when absent). */
function sessionEnd(environment: Record<string, string>, input?: string) {
  return runProcess('/bin/sh', ['-c', hookCommand(core.shim, 'idle')], environment, root, input);
}

async function newSession(name: string): Promise<string> {
  const result = await core.cli(['session', 'new', '--workspace', 'default', '--name', name]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout.trim();
}

/** `bar show` in UTC, so its clock times are those of `utcClock`. */
async function barShow(id: string): Promise<string> {
  const result = await core.cli(['bar', 'show', id], { TZ: 'UTC' });
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout.replace(/\n$/, '');
}

async function barItems(id: string): Promise<BarItem[]> {
  return JSON.parse((await core.cli(['bar', 'show', id, '--json'])).stdout) as BarItem[];
}

async function sessionStatus(id: string): Promise<string> {
  const result = await core.cli(['session', 'list', '--json']);
  return (JSON.parse(result.stdout) as Session[]).find((s) => s.id === id)?.status.state ?? 'missing';
}

const SILENT = { code: 0, stdout: '', stderr: '' };

/** A Unix time as `bar show` prints it in UTC: `HH:MM`, with the weekday (`Fri 18:40`) when `day`. */
function utcClock(unixSeconds: number, day: boolean): string {
  const date = new Date(unixSeconds * 1000);
  const clock = `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
  return day ? `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getUTCDay()]} ${clock}` : clock;
}

/** A template line written to the data folder's `bar.txt` while `body` runs. */
async function withBarTxt(text: string, body: () => Promise<void>): Promise<void> {
  const path = join(core.dataDir, 'bar.txt');
  writeFileSync(path, text);
  try {
    await body();
  } finally {
    rmSync(path, { force: true });
  }
}

describe.runIf(posix)('the status line command (bar report)', () => {
  it("draws a Max subscription's limits from .claude.json and the status line JSON", async () => {
    const id = await newSession('max');
    const now = Math.floor(Date.now() / 1000);
    const json = { ...withLimits(now), effort: { level: 'high' } };
    const { five_hour: fiveHour, seven_day: sevenDay } = json.rate_limits;
    expect(await statusLine(env(id, MAX_5X, { TZ: 'UTC' }), json)).toEqual(SILENT);
    // The default line, pushed right by a leading spacer (not printed at the line's start): the
    // model and its effort, meters of the part used, 10 cells, the percentage and the reset time.
    expect(await barShow(id)).toBe(`Max 5x │ Opus ◕ high │ 5h ▰▰▰▱▱▱▱▱▱▱ 30% ${utcClock(fiveHour.resets_at, false)} │ Week ▰▱▱▱▱▱▱▱▱▱ 10% ${utcClock(sevenDay.resets_at, true)}`);
    expect((await barItems(id))[0]).toEqual({ type: 'spacer' });
    expect(await barItems(id)).toContainEqual({ type: 'text', text: '◕ high', title: 'Reasoning effort: high' });
    // Each meter twice: as reported until the reset, the estimate from it.
    const meters = (await barItems(id)).filter((item) => item.type === 'meter');
    expect(meters).toEqual([
      expect.objectContaining({ value: 0.3, width: 10, until: fiveHour.resets_at, title: `5-hour limit: 30% used, resets ${utcClock(fiveHour.resets_at, true)}` }),
      expect.objectContaining({ value: 0, width: 10, from: fiveHour.resets_at, title: expect.stringMatching(/; next reset estimated at .* until Claude's next answer$/) }),
      expect.objectContaining({ value: 0.1, width: 10, until: sevenDay.resets_at, title: `Weekly limit: 10% used, resets ${utcClock(sevenDay.resets_at, true)}` }),
      expect.objectContaining({ value: 0, width: 10, from: sevenDay.resets_at }),
    ]);
    // The default template says `meter style: text`: its meters carry no style.
    for (const meter of meters) expect(meter).not.toHaveProperty('style');
  });

  it('shows the model alone for a model without effort', async () => {
    const id = await newSession('no-effort');
    const now = Math.floor(Date.now() / 1000);
    const json = withLimits(now);
    expect(await statusLine(env(id, MAX_5X, { TZ: 'UTC' }), json)).toEqual(SILENT);
    expect(await barShow(id)).toBe(`Max 5x │ Opus │ 5h ▰▰▰▱▱▱▱▱▱▱ 30% ${utcClock(json.rate_limits.five_hour.resets_at, false)} │ Week ▰▱▱▱▱▱▱▱▱▱ 10% ${utcClock(json.rate_limits.seven_day.resets_at, true)}`);
  });

  it('shows a window whose reset has passed as reset: nothing used, the next reset 5 hours after the old one', async () => {
    const id = await newSession('passed');
    const now = Math.floor(Date.now() / 1000);
    const oldReset = now - 600;
    const json = { rate_limits: { five_hour: { used_percentage: 97, resets_at: oldReset }, seven_day: { used_percentage: 10, resets_at: now + 86_400 * 3 } } };
    expect(await statusLine(env(id, MAX_5X, { TZ: 'UTC' }), json)).toEqual(SILENT);
    expect(await barShow(id)).toMatch(new RegExp(`^Max 5x │ 5h ▱▱▱▱▱▱▱▱▱▱ 0% ${utcClock(oldReset + 18_000, false)} │ Week `));
    await withBarTxt('subscription: {5h.reset}\n', async () => {
      expect(await statusLine(env(id, MAX_5X), json)).toEqual(SILENT);
      expect(await barShow(id)).toMatch(/^4h (49|50)m$/);
    });
  });

  it("keeps the 5h part from the previous report when a report has no five_hour", async () => {
    const id = await newSession('kept');
    const now = Math.floor(Date.now() / 1000);
    const json = withLimits(now);
    const fiveHourReset = json.rate_limits.five_hour.resets_at;
    const weekReset = now + 86_400 * 2;
    expect(await statusLine(env(id, MAX_5X, { TZ: 'UTC' }), json)).toEqual(SILENT);
    const withoutFiveHour = { rate_limits: { seven_day: { used_percentage: 20, resets_at: weekReset } } };
    expect(await statusLine(env(id, MAX_5X, { TZ: 'UTC' }), withoutFiveHour)).toEqual(SILENT);
    expect(await barShow(id)).toBe(`Max 5x │ 5h ▰▰▰▱▱▱▱▱▱▱ 30% ${utcClock(fiveHourReset, false)} │ Week ▰▰▱▱▱▱▱▱▱▱ 20% ${utcClock(weekReset, true)}`);
    // Kept on through the next report too (the memo carries it), until a report has it again.
    expect(await statusLine(env(id, MAX_5X, { TZ: 'UTC' }), withoutFiveHour)).toEqual(SILENT);
    expect(await barShow(id)).toMatch(/^Max 5x │ 5h ▰▰▰▱▱▱▱▱▱▱ 30% /);
    const fresh = { rate_limits: { ...withoutFiveHour.rate_limits, five_hour: { used_percentage: 50, resets_at: fiveHourReset } } };
    expect(await statusLine(env(id, MAX_5X, { TZ: 'UTC' }), fresh)).toEqual(SILENT);
    expect(await barShow(id)).toMatch(/^Max 5x │ 5h ▰▰▰▰▰▱▱▱▱▱ 50% /);
    // A cleared bar forgets the windows.
    expect((await core.cli(['bar', 'clear', id])).code).toBe(0);
    expect(await statusLine(env(id, MAX_5X, { TZ: 'UTC' }), withoutFiveHour)).toEqual(SILENT);
    expect(await barShow(id)).not.toContain('30%');
    expect(await barShow(id)).not.toContain('50%');
  });

  it('draws meters of the part left and of another width with the settings in bar.txt, a wrong setting as a red item', async () => {
    const id = await newSession('settings');
    await withBarTxt('meters: left\nmeter width: 6\nsubscription: {plan} │ 5h {5h.meter} {5h.percent} │ {week.meter}\n', async () => {
      await statusLine(env(id, MAX_5X), withLimits());
      expect(await barShow(id)).toBe('Max 5x │ 5h ▰▰▰▰▱▱ 70% │ ▰▰▰▰▰▱');
    });
    await withBarTxt('meter width: 30\nsubscription: {plan} │ {5h.meter}\n', async () => {
      await statusLine(env(id, MAX_5X), withLimits());
      expect(await barShow(id)).toBe('bar.txt:1: meter width "30"? │ Max 5x │ ▰▰▰▱▱▱▱▱▱▱');
      expect(await barItems(id)).toContainEqual(expect.objectContaining({ type: 'text', text: 'bar.txt:1: meter width "30"?', color: 'red' }));
    });
  });

  it('draws graphic meters with meter style: graphic in bar.txt, still ▰▱ in bar show', async () => {
    const id = await newSession('graphic');
    await withBarTxt('meter style: graphic\nsubscription: {plan} │ 5h {5h} │ {context}\n', async () => {
      await statusLine(env(id, MAX_5X), { ...withLimits(), context_window: { remaining_percentage: 60 } });
      expect(await barShow(id)).toMatch(/^Max 5x │ 5h ▰▰▰▱▱▱▱▱▱▱ 30% \d\d:\d\d │ ▰▰▰▰▱▱▱▱▱▱$/);
      const meters = (await barItems(id)).filter((item) => item.type === 'meter');
      expect(meters).toHaveLength(3);
      for (const meter of meters) expect(meter).toMatchObject({ style: 'graphic', width: 10 });
    });
  });

  it('draws API and the cost with ANTHROPIC_API_KEY', async () => {
    const id = await newSession('api');
    expect(await statusLine(env(id, MAX_5X, { ANTHROPIC_API_KEY: 'sk-ant-test' }), { cost: { total_cost_usd: 1.8432 } })).toEqual(SILENT);
    expect(await barShow(id)).toBe('API │ $1.84');
  });

  it('still names the plan when .claude.json has a changed format', async () => {
    const id = await newSession('changed');
    const changed = { oauthAccount: { organizationType: 'claude_ultra', userRateLimitTier: 'tier_ultra_20x' } };
    await statusLine(env(id, changed), withLimits());
    expect(await barShow(id)).toMatch(/^Ultra 20x │ Opus │ 5h /);
    await statusLine(env(id, { somethingElse: true }), withLimits());
    expect(await barShow(id)).toMatch(/^Subscription │ Opus │ 5h /);
    await statusLine(env(id, { somethingElse: true }), { cost: { total_cost_usd: 0.5 } });
    expect(await barShow(id)).toBe('API │ $0.50');
  });

  it("sends the status line's session_id (a valid one, a wrong one, none) without changing the bar or the CLI's surface", async () => {
    const id = await newSession('claude-id');
    // One reading for every report: a minute that turns between two would change the reset times.
    const limits = withLimits();
    const environment = env(id, MAX_5X);
    const first = await statusLine(environment, { ...limits, session_id: '11111111-2222-4333-8444-555555555555' });
    expect(first).toEqual(SILENT);
    const barText = await barShow(id);
    expect(barText).not.toBe('(empty)');
    expect(await statusLine(environment, { ...limits, session_id: 'not-a-uuid' })).toEqual(SILENT);
    expect(await statusLine(environment, { ...limits, session_id: 7 })).toEqual(SILENT);
    expect(await barShow(id)).toBe(barText);
    // The id is internal: no CLI help and no skill text mention it.
    const help = await core.cli(['bar', 'report', '--help']);
    expect(help.stdout + help.stderr).not.toMatch(/claudeSession|session_id/);
    expect(readFileSync(join(import.meta.dirname, '../../src/cli/skill.md'), 'utf8')).not.toMatch(/claudeSession|session_id/);
  });

  it("remembers the status line's session_id in the Model (a valid one, a wrong one, a bar with no items)", async () => {
    const dataDir = join(root, 'inproc');
    const home = join(root, 'inproc-home');
    mkdirSync(dataDir);
    mkdirSync(home);
    const inProcess = await startCore({
      backend: hostBackend(dataDir),
      dataDir,
      home,
      shellOverride: '/bin/bash --noprofile --norc',
      shellEnv: { ...sanitizedEnv(), PS1: '$ ' },
      loginEnv: sanitizedEnv(),
      host: { killGraceMs: 300 },
      api: true,
    });
    try {
      const workspace = inProcess.model.listWorkspaces()[0]!;
      const session = inProcess.model.createSession({ workspace: workspace.id, name: 'claude-id' });
      const report = (json: unknown) => {
        const environment = claudeEnv(join(root, `c${++counter}`), { MINDAL_SOCKET: inProcess.socketPath, MINDAL_SESSION_ID: session.id, MINDAL_DATA_DIR: dataDir }, MAX_5X);
        return runProcess(process.execPath, [CLI, 'bar', 'report'], environment, root, JSON.stringify(json));
      };
      const valid = '11111111-2222-4333-8444-555555555555';
      expect(await report({ ...withLimits(), session_id: valid })).toEqual(SILENT);
      expect(inProcess.model.findClaudeSessions(valid)).toEqual([session.id]);
      // A wrong or non-string id leaves the remembered one as it is.
      expect(await report({ ...withLimits(), session_id: 'not-a-uuid' })).toEqual(SILENT);
      expect(await report({ ...withLimits(), session_id: 7 })).toEqual(SILENT);
      expect(inProcess.model.findClaudeSessions(valid)).toEqual([session.id]);
      // A template that renders no items still sends the id.
      writeFileSync(join(dataDir, 'bar.txt'), 'subscription:\n');
      const other = '99999999-8888-4777-8666-555555555555';
      expect(await report({ session_id: other })).toEqual(SILENT);
      expect(inProcess.model.getBar({ session: session.id }).items).toEqual([]);
      expect(inProcess.model.findClaudeSessions(other)).toEqual([session.id]);
    } finally {
      await inProcess.shutdown();
    }
  });

  it('does nothing without MINDAL_SESSION_ID', async () => {
    const id = await newSession('outside');
    expect(await statusLine(env(null, MAX_5X, { MINDAL_SOCKET: core.socket }), withLimits())).toEqual(SILENT);
    const bare = await runProcess(core.shim, ['bar', 'report'], env(null, MAX_5X, { MINDAL_SOCKET: core.socket }), root, JSON.stringify(withLimits()));
    expect(bare).toEqual(SILENT);
    expect(await barShow(id)).toBe('(empty)');
  });

  it('starts no CLI without MINDAL_SESSION_ID, also in the note\'s command', async () => {
    // A stand-in shim that leaves a mark when it runs.
    const dir = join(root, 'guard');
    mkdirSync(dir);
    const mark = join(dir, 'ran');
    const shim = join(dir, 'mindal');
    writeFileSync(shim, `#!/bin/sh\ncat >/dev/null\ntouch '${mark}'\n`);
    chmodSync(shim, 0o755);
    const json = JSON.stringify(withLimits());
    expect(await runProcess('/bin/sh', ['-c', statusLineCommand(shim)], env(null), root, json)).toEqual(SILENT);
    const own = await runProcess('/bin/sh', ['-c', feedingStatusLineCommand(shim, "printf 'own:'; cat")], env(null), root, json);
    expect(own).toEqual({ code: 0, stdout: `own:${json}`, stderr: '' });
    expect(existsSync(mark)).toBe(false);
    // Inside a session the same commands run it.
    expect(await runProcess('/bin/sh', ['-c', statusLineCommand(shim)], env(null, undefined, { MINDAL_SESSION_ID: 's_abcd' }), root, json)).toEqual(SILENT);
    expect(existsSync(mark)).toBe(true);
  });

  it('is silent and exits 0 when Mindal is not running, for input that is not JSON and for a closed session', async () => {
    const dataDir = join(root, 'stopped');
    const stopped = await writeCliShim({ binDir: join(dataDir, 'bin'), dataDir, runtime: process.execPath, script: CLI });
    const outside = env(null, MAX_5X, { MINDAL_SESSION_ID: 's_abcd' });
    const json = JSON.stringify(withLimits());
    expect(await runProcess('/bin/sh', ['-c', statusLineCommand(stopped)], outside, root, json)).toEqual(SILENT);
    // The same CLI call without the wrapping fails with 4: the wrapping is what hides it.
    expect((await runProcess(stopped, ['bar', 'report'], outside, root, json)).code).toBe(4);

    const id = await newSession('not-json');
    expect(await runProcess('/bin/sh', ['-c', statusLineCommand(core.shim)], env(id, MAX_5X), root, 'not json')).toEqual(SILENT);
    expect((await runProcess(core.shim, ['bar', 'report'], env(id, MAX_5X), root, 'not json')).code).toBe(2);
    expect(await barShow(id)).toBe('(empty)');

    expect((await core.cli(['session', 'close', id])).code).toBe(0);
    expect(await statusLine(env(id, MAX_5X), withLimits())).toEqual(SILENT);
  });

  it("keeps the output of the user's own status line and feeds the bar with the note's command", async () => {
    const id = await newSession('own');
    const command = feedingStatusLineCommand(core.shim, "printf 'own:'; cat # mine");
    const json = JSON.stringify({ cost: { total_cost_usd: 2 } });
    const result = await runProcess('/bin/sh', ['-c', command], env(id, undefined, { ANTHROPIC_API_KEY: 'sk-ant-test' }), root, json);
    expect(result).toEqual({ code: 0, stdout: `own:${json}`, stderr: '' });
    expect(await barShow(id)).toBe('API │ $2.00');
  });

  it('draws an edited bar.txt after bar customize, an unknown block as a red item', async () => {
    const customize = await core.cli(['bar', 'customize']);
    const path = join(core.dataDir, 'bar.txt');
    expect(customize).toEqual({ code: 0, stdout: `Bar template: ${path} (created from the default)\n`, stderr: '' });
    expect(readFileSync(path, 'utf8')).toContain('subscription:');
    try {
      writeFileSync(path, 'subscription: {model|blue} on {plan} │ 5h left {5h.left} {"!"|red} │ {bogus}\n');
      const id = await newSession('custom');
      await statusLine(env(id, MAX_5X), withLimits());
      expect(await barShow(id)).toBe('Opus on Max 5x │ 5h left 70% ! │ {bogus?}');
      const items = await barItems(id);
      expect(items).toContainEqual({ type: 'text', text: 'Opus', color: 'blue' });
      expect(items).toContainEqual({ type: 'text', text: '!', color: 'red' });
      expect(items).toContainEqual(expect.objectContaining({ type: 'text', text: '{bogus?}', color: 'red' }));
      expect((await core.cli(['bar', 'customize', '--json'])).stdout).toBe(`${JSON.stringify({ path, created: false })}\n`);
    } finally {
      rmSync(path, { force: true });
    }
  });
});

describe.runIf(posix)('the SessionEnd hook (status set idle --hook)', () => {
  async function reported(name: string): Promise<{ id: string; environment: Record<string, string> }> {
    const id = await newSession(name);
    const environment = env(id, MAX_5X);
    await statusLine(environment, withLimits());
    expect(await barShow(id)).toMatch(/^Max 5x/);
    return { id, environment };
  }

  it('clears the bar when Claude ends, also with empty or invalid input', async () => {
    const { id, environment } = await reported('ends');
    expect(await sessionEnd(environment, JSON.stringify({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }))).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('idle');
    expect(await barShow(id)).toBe('(empty)');

    for (const input of [undefined, '', '{"reason":']) {
      await statusLine(environment, withLimits());
      expect(await barShow(id)).not.toBe('(empty)');
      expect(await sessionEnd(environment, input)).toEqual(SILENT);
      expect(await barShow(id)).toBe('(empty)');
    }
  });

  it('keeps the bar for /clear (reason "clear")', async () => {
    const { id, environment } = await reported('cleared');
    expect(await sessionEnd(environment, JSON.stringify({ hook_event_name: 'SessionEnd', reason: 'clear' }))).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('idle');
    expect(await barShow(id)).toMatch(/^Max 5x/);
  });

  /** Runs the SessionEnd hook with `input` written to a stdin that stays open (never ended) until the hook has exited. */
  function sessionEndOpenStdin(environment: Record<string, string>, input: string): Promise<number | null> {
    return new Promise<number | null>((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', hookCommand(core.shim, 'idle')], { env: environment, cwd: root, stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin!.write(input);
      child.on('error', reject);
      child.on('exit', (exitCode) => {
        child.stdin!.destroy();
        resolve(exitCode);
      });
    });
  }

  it('does not wait for input that never ends (at most 500 ms), and clears the bar', async () => {
    const { id, environment } = await reported('late');
    const started = Date.now();
    expect(await sessionEndOpenStdin(environment, '{"reason":')).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await sessionStatus(id)).toBe('idle');
    expect(await barShow(id)).toBe('(empty)');
  });

  it('keeps the bar for reason "clear" written to a stdin that stays open', async () => {
    const { id, environment } = await reported('late-clear');
    expect(await sessionEndOpenStdin(environment, JSON.stringify({ hook_event_name: 'SessionEnd', reason: 'clear' }))).toBe(0);
    expect(await sessionStatus(id)).toBe('idle');
    expect(await barShow(id)).toMatch(/^Max 5x/);
  });

  it('leaves the bar alone for a claude started by another claude', async () => {
    const { id, environment } = await reported('nested');
    expect((await core.cli(['status', 'set', id, 'working'])).code).toBe(0);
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
    // The inner claude's status line (an API key: it would draw `API │ …`) and SessionEnd hook.
    const statusLineScript = script('status-line.sh', [statusLineCommand(core.shim)]);
    const hookScript = script('session-end.sh', [hookCommand(core.shim, 'idle')]);
    const inner = script('inner.sh', [
      `printf '%s' '{"cost":{"total_cost_usd":9}}' | ANTHROPIC_API_KEY=sk-ant-test /bin/sh ${statusLineScript}`,
      `printf '%s' '{"reason":"other"}' | /bin/sh ${hookScript}`,
    ]);
    // The outer claude's Bash tool runs the inner claude; a shell stays between the two.
    const outer = script('outer.sh', [`/bin/sh -c '${claude} ${inner}; true'`]);
    expect(await runProcess(claude, [outer], environment, root)).toEqual(SILENT);
    expect(await barShow(id)).toMatch(/^Max 5x/);
    expect(await sessionStatus(id)).toBe('working');
  });
});
