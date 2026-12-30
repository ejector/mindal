// Performance check (`npm run perf`): the Electron app with 20 sessions (the default shell plus
// 19 created through the CLI), 10 of them printing heavy output, one of those shown in the
// window. Main's event-loop delay (`monitorEventLoopDelay`), RSS and CPU are measured in main
// while the sessions are idle and while they print, and printed as a table. The numbers tell
// whether the SessionHost can stay in Electron main or should move to a utility process.
//
// Environment: MINDAL_PERF_SECONDS (the heavy phase, default 30), MINDAL_PERF_IDLE_SECONDS
// (default 10), MINDAL_PERF_COMMAND (the heavy output loop typed into each heavy session).
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import {
  expectTerminalText,
  launchApp,
  mindal,
  mindalJson,
  readySelectedSession,
  repoRoot,
  screenshot,
  selectedSession,
  sessionRow,
  terminalText,
  type LaunchedApp,
} from '../e2e/helpers';
import { HEADER, cpuSeconds, formatTable, phaseRow, summarize, type PhaseSample } from './report';

const SESSIONS = 20;
const HEAVY = 10;
const HEAVY_SECONDS = secondsFromEnv('MINDAL_PERF_SECONDS', 30);
const IDLE_SECONDS = secondsFromEnv('MINDAL_PERF_IDLE_SECONDS', 10);
/** About 49 KB every 0.1 s per session (~0.4 MB/s; ~4 MB/s for the ten): a busy build log. */
const HEAVY_COMMAND = process.env.MINDAL_PERF_COMMAND ?? 'while :; do seq 1 10000; sleep 0.1; done';

let launched: LaunchedApp | null = null;

/** A positive number of seconds from the environment, or the default when the variable is unset. */
function secondsFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`${name} must be a positive number of seconds, got "${raw}"`);
  return seconds;
}

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

/** What the `mindal-host` processes of a data folder have used until now. */
function hostsUsage(dataDir: string): { cpuMicros: number; rssKiB: number } {
  const usage = { cpuMicros: 0, rssKiB: 0 };
  for (const line of execFileSync('ps', ['-A', '-ww', '-o', 'rss=,time=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n')) {
    const [, rss, time, args = ''] = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
    if (!args.startsWith(join(dataDir, 'host') + '/')) continue;
    usage.cpuMicros += cpuSeconds(time!) * 1e6;
    usage.rssKiB += Number(rss);
  }
  return usage;
}

/** Measures main for `seconds`: event-loop delay, RSS every second, CPU time, all processes' memory at the end; and the hosts. */
async function measurePhase({ app, dataDir }: LaunchedApp, seconds: number): Promise<PhaseSample> {
  const before = hostsUsage(dataDir);
  const sample = await measureMain(app, seconds);
  const after = hostsUsage(dataDir);
  return { ...sample, hosts: { cpuMicros: after.cpuMicros - before.cpuMicros, rssKiB: after.rssKiB } };
}

function measureMain(app: ElectronApplication, seconds: number): Promise<Omit<PhaseSample, 'hosts'>> {
  return app.evaluate(async ({ app: electronApp }, ms) => {
    const { monitorEventLoopDelay } = process.getBuiltinModule('node:perf_hooks');
    const resolutionMs = 1;
    const histogram = monitorEventLoopDelay({ resolution: resolutionMs });
    const rssBytes = [process.memoryUsage().rss];
    const cpuStart = process.cpuUsage();
    const started = Date.now();
    histogram.enable();
    const sampler = setInterval(() => rssBytes.push(process.memoryUsage().rss), 1000);
    await new Promise((resolve) => setTimeout(resolve, ms));
    clearInterval(sampler);
    histogram.disable();
    rssBytes.push(process.memoryUsage().rss);
    const cpu = process.cpuUsage(cpuStart);
    const appKiB = electronApp.getAppMetrics().reduce((sum, metric) => sum + metric.memory.workingSetSize, 0);
    return {
      delayNs: { p50: histogram.percentile(50), p99: histogram.percentile(99), max: histogram.max },
      resolutionMs,
      rssBytes,
      cpuMicros: cpu.user + cpu.system,
      elapsedMs: Date.now() - started,
      appKiB,
    };
  }, seconds * 1000);
}

test('20 sessions, 10 with heavy output, one shown in the window', async () => {
  test.setTimeout((IDLE_SECONDS + HEAVY_SECONDS) * 1000 + 180_000);
  launched = await launchApp();
  const { window, dataDir } = launched;
  await readySelectedSession(launched);

  // The default workspace's shell is session 1; the CLI creates the other 19.
  const heavy: Session[] = [];
  for (let i = 1; i < SESSIONS; i++) {
    const name = i <= HEAVY ? `heavy-${i}` : `idle-${i - HEAVY}`;
    const session = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', name]);
    if (i <= HEAVY) heavy.push(session);
  }
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions).toHaveLength(SESSIONS);

  // Open a heavy session in the window.
  const shown = heavy[0]!;
  await sessionRow(window, shown.name).click();
  await expect.poll(() => selectedSession(window)).toBe(shown.id);
  await expectTerminalText(window, shown.id, /\$ $/);

  // Every shell has printed its prompt, so the idle phase does not measure shells starting.
  for (const session of sessions) {
    await expect
      .poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', session.id, '--lines', '1'])).text, { timeout: 30_000 })
      .toMatch(/\$$/);
  }

  const idle = summarize(`idle, ${SESSIONS} sessions`, await measurePhase(launched, IDLE_SECONDS));

  for (const session of heavy) {
    const written = await mindal(dataDir, ['session', 'write', session.id, HEAVY_COMMAND]);
    expect(written.code, written.stderr).toBe(0);
    expect((await mindal(dataDir, ['session', 'press', session.id, 'enter'])).code).toBe(0);
  }
  // The shown session is printing in the window.
  await expectTerminalText(window, shown.id, /^\d+$/m);
  const busy = summarize(`${HEAVY} printing, 1 shown`, await measurePhase(launched, HEAVY_SECONDS));
  await screenshot(window, 'perf-heavy-output');

  // Stop the output: every heavy session gets its prompt back and the window follows.
  for (const session of heavy) expect((await mindal(dataDir, ['session', 'press', session.id, 'ctrl+c'])).code).toBe(0);
  for (const session of heavy) {
    await expect
      .poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', session.id, '--lines', '1'])).text, { timeout: 30_000 })
      .toMatch(/\$$/);
  }
  await expect.poll(() => terminalText(window, shown.id), { timeout: 30_000 }).toMatch(/\$ $/);

  const table = formatTable(HEADER, [phaseRow(idle), phaseRow(busy)]);
  const report = [
    `Mindal performance check (${process.platform} ${process.arch}, ${SESSIONS} sessions, heavy command: ${HEAVY_COMMAND})`,
    '',
    table,
  ].join('\n');
  console.log(`\n${report}\n`);
  const outDir = join(repoRoot, 'test-results', 'perf');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'report.txt'), `${report}\n`);
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify({ idle, busy, command: HEAVY_COMMAND }, null, 2)}\n`);
});
