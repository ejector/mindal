// Emoji take 2 columns in the window, also those made of several characters: a bar after each of
// them stands in one column, at once and in a new snapshot.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp, readySelectedSession, screenshot, terminalText, typeCommand, windows, type LaunchedApp } from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

const EMOJI = ['😀', '🚀', '❤️', '✔️', '🇺🇦', '🇯🇵', '1️⃣', '#️⃣', '👍🏽', '☝🏿', '👨‍👩‍👧‍👦', '👩🏽‍💻', '🏳️‍🌈', '日'];

test('a bar after an emoji stands in the right column', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const session = await readySelectedSession(launched);
  const file = join(dataDir, 'emoji.txt');
  const rows = ['ab', ...EMOJI, ...EMOJI.map((emoji) => emoji.repeat(3) + 'cd')];
  writeFileSync(file, rows.map((row) => `${row}${row.endsWith('cd') ? '' : '......'}¦\n`).join('') + 'end\n');
  await typeCommand(launched, windows ? `Get-Content -Encoding utf8 '${file}'` : `cat '${file}'`);

  const columns = (): Promise<number[] | null> =>
    window.evaluate(
      (id) => (window as unknown as { mindalDebug: { columns(session: string, character: string): number[] | null } }).mindalDebug.columns(id, '¦'),
      session,
    );
  const expected = rows.map(() => 8);
  await expect.poll(columns).toEqual(expected);
  await screenshot(window, 'emoji-widths');

  // A new page has only what the snapshot of the terminal in main gives it.
  await window.reload();
  await expect.poll(() => window.evaluate(() => 'mindalDebug' in window)).toBe(true);
  await expect.poll(columns).toEqual(expected);
  await screenshot(window, 'emoji-widths-snapshot');
});

test('an emoji stays when a program takes it for one column', async () => {
  test.skip(windows, 'ConPTY writes the screen anew with its own widths');
  launched = await launchApp();
  const { window, dataDir } = launched;
  const session = await readySelectedSession(launched);
  const file = join(dataDir, 'vim.txt');
  // As vim writes a line: it puts the cursor where it expects it after such an emoji.
  const rows = [['', '⚠️', ': note'], ['- **', '❤️', 'Thanks**'], ['(', 'ℹ️', ') info'], ['| ', '✔️', ' | yes |']] as const;
  writeFileSync(file, rows.map(([before, emoji, after]) => `${before}${emoji}\x1b[${before.length + 2}G${after}\n`).join(''));
  await typeCommand(launched, `clear; cat '${file}'`);
  const shown = rows.map((row) => row.join('').replace('\ufe0f', '')).join('\n');
  await expect.poll(async () => (await terminalText(window, session)).replace(/ +$/gm, '')).toContain(shown);
  await screenshot(window, 'emoji-one-column');
});
