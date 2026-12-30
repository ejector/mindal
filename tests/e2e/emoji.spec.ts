// Emoji take 2 columns in the window, also those made of several characters: a bar after each of
// them stands in one column, at once and in a new snapshot.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp, mindal, readySelectedSession, screenshot, terminalLook, typeCommand, windows, type LaunchedApp } from './helpers';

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

  // A new theme brings a new snapshot of the terminal in main.
  expect(await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'light'])).toMatchObject({ code: 0 });
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ background: '#ffffff' });
  await expect.poll(columns).toEqual(expected);
  await screenshot(window, 'emoji-widths-snapshot');
});
