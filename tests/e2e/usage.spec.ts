// The usage bar under the terminal: empty grey meters with `—` before any report, then the
// Claude limits a status line report brings (the part left as segments, the countdown to the
// reset), kept across a restart.
import { rmSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { launchApp, mindal, screenshot, tempDir, type LaunchedApp } from './helpers';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface UsageText {
  fiveHour: string;
  sevenDay: string;
  filled: [number, number];
}

function usageText(window: Page): Promise<UsageText> {
  return window.evaluate(() => (window as unknown as { mindalDebug: { usage(): UsageText } }).mindalDebug.usage());
}

test('the usage bar shows the Claude limits a status line reports, and keeps them after a restart', async () => {
  // A data folder of the test's own: it outlives the first app.
  const dataDir = tempDir('mindal-e2e-usage-');
  extraDirs.push(dataDir);
  launched = await launchApp({ dataDir });
  const { window } = launched;

  const bar = window.locator('#usage-bar');
  await expect(bar).toBeVisible();
  // Under the terminal, on its right, a quarter of its width.
  const area = (await window.locator('#terminal-area').boundingBox())!;
  const panel = (await bar.locator('.usage').boundingBox())!;
  expect(panel.y).toBeGreaterThanOrEqual(area.y + area.height - 1);
  expect(Math.abs(panel.x + panel.width - (area.x + area.width - 12))).toBeLessThan(2);
  expect(panel.width).toBeGreaterThanOrEqual(240);
  expect(panel.width).toBeLessThan(area.width / 2);

  expect(await usageText(window)).toEqual({ fiveHour: '—', sevenDay: '—', filled: [0, 0] });
  await expect(bar.locator('.usage-row[data-window="fiveHour"]')).toHaveAttribute('data-level', 'none');
  await screenshot(window, 'usage-empty');

  // What Claude Code passes to its status line command.
  const now = Math.floor(Date.now() / 1000);
  const input = {
    model: { id: 'claude-opus-5-5' },
    rate_limits: {
      five_hour: { used_percentage: 42, resets_at: now + 2 * 3600 + 15 * 60 + 30 },
      seven_day: { used_percentage: 80, resets_at: now + 86_400 + 4 * 3600 + 30 * 60 },
    },
  };
  const report = await mindal(dataDir, ['usage', 'report'], {}, JSON.stringify(input));
  expect(report, report.stderr).toMatchObject({ code: 0, stdout: '' });

  await expect.poll(() => usageText(window)).toMatchObject({ fiveHour: expect.stringMatching(/^2h 1[45]m$/), sevenDay: '1d 4h', filled: [12, 4] });
  await expect(bar.locator('.usage-row[data-window="fiveHour"]')).toHaveAttribute('data-level', 'ok');
  await expect(bar.locator('.usage-row[data-window="sevenDay"]')).toHaveAttribute('data-level', 'low');
  await expect(bar.locator('.usage-row[data-window="fiveHour"]')).toHaveAttribute('title', /42% used, 58% left\nResets /);
  await screenshot(window, 'usage-reported');

  // The usage is kept across a restart.
  await launched.close();
  launched = await launchApp({ dataDir });
  await expect.poll(() => usageText(launched!.window)).toMatchObject({ fiveHour: expect.stringMatching(/^2h 1[45]m$/), sevenDay: '1d 4h' });
});

test('the countdown shows minutes and seconds in the last hour, and ticks', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const now = Math.floor(Date.now() / 1000);
  const input = { rate_limits: { five_hour: { used_percentage: 95, resets_at: now + 90 } } };
  expect((await mindal(dataDir, ['usage', 'report'], {}, JSON.stringify(input))).code).toBe(0);
  await expect.poll(() => usageText(window)).toMatchObject({ fiveHour: expect.stringMatching(/^1m \d\ds$|^1m \ds$/), sevenDay: '—', filled: [1, 0] });
  await expect(window.locator('.usage-row[data-window="fiveHour"]')).toHaveAttribute('data-level', 'critical');
  const first = (await usageText(window)).fiveHour;
  await expect.poll(() => usageText(window).then((u) => u.fiveHour), { timeout: 3000 }).not.toBe(first);
  await screenshot(window, 'usage-critical');
});
