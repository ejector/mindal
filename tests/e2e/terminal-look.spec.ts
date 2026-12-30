// The terminal's look from the settings: `terminal.font-size`, `terminal.font-family` and
// `terminal.theme` change the open terminal at once (a program asking for the background colour
// gets the light one), and Cmd/Ctrl =, - and 0 zoom the terminal text and reset it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  expectTerminalText,
  launchApp,
  mindal,
  PROMPT,
  PROMPT_AT_END,
  readySelectedSession,
  removeTempDir,
  screenshot,
  terminalLook,
  terminalRows,
  terminalText,
  tempDir,
  typeCommand,
  windows,
  type LaunchedApp,
} from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

/** The key that zooms with `=`, `-` and `0`. */
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

const cols = (launch: LaunchedApp, session: string) =>
  launch.window.evaluate((id) => (window as unknown as { mindalDebug: { cols(s: string): number | null } }).mindalDebug.cols(id), session);

test('font size, font and theme from the settings apply at once', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const session = await readySelectedSession(launched);
  expect(await terminalLook(window, session)).toMatchObject({ fontSize: 13, background: '#1e1e1e' });
  const colsBefore = (await cols(launched, session))!;
  const rowsBefore = await terminalRows(window, session);

  const size = await mindal(dataDir, ['settings', 'set', 'terminal.font-size', '16']);
  expect(size, size.stderr).toMatchObject({ code: 0 });
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontSize: 16 });
  // Larger cells: fewer columns and rows, which the program is told too.
  await expect.poll(() => cols(launched!, session)).toBeLessThan(colsBefore);
  await expect.poll(() => terminalRows(window, session)).toBeLessThan(rowsBefore);

  const font = await mindal(dataDir, ['settings', 'set', 'terminal.font-family', 'Courier New, monospace']);
  expect(font, font.stderr).toMatchObject({ code: 0 });
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontFamily: 'Courier New, monospace' });
  // The session bar's meters use the terminal's font too.
  expect(await window.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--terminal-font').trim())).toBe('Courier New, monospace');

  const theme = await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'light']);
  expect(theme, theme.stderr).toMatchObject({ code: 0 });
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ background: '#ffffff' });
  // The terminal area's inset shows the theme's background.
  expect(await window.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(255, 255, 255)');
  if (!windows) {
    // A program asking for the background colour (OSC 11) gets the light one. It turns the echo off
    // before it asks: the answer may come before `read` does so.
    await typeCommand(launched, "stty -echo; printf '\\033]11;?\\033\\\\'; IFS= read -r -t 3 -d '\\' r; stty echo; echo \"BG=${r:5:18}\"");
    await expectTerminalText(window, session, /^BG=rgb:ffff\/ffff\/ffff$/m);
  } else {
    await typeCommand(launched, 'echo light-theme');
    await expectTerminalText(window, session, /^light-theme\s*$/m);
  }
  await screenshot(window, 'terminal-look-light');

  // A theme file in themes/: its colours, and a change of the file applies at once.
  const themes = `${dataDir}/themes`;
  mkdirSync(themes, { recursive: true });
  writeFileSync(`${themes}/paper.json`, JSON.stringify({ background: '#f5f0e1', foreground: '#3b3b3b' }));
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'paper'])).code).toBe(0);
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ background: '#f5f0e1' });
  writeFileSync(`${themes}/paper.json`, JSON.stringify({ background: '#e8e0c8', foreground: '#3b3b3b' }));
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ background: '#e8e0c8' });
  // A broken theme file: dark, and the message at the bottom.
  writeFileSync(`${themes}/paper.json`, '{');
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ background: '#1e1e1e' });
  await expect(window.locator('.error-bar')).toContainText('themes/paper.json: not valid JSON');
  await screenshot(window, 'terminal-look-theme-error');
});

const attaches = (launch: LaunchedApp, session: string) =>
  launch.window.evaluate((id) => (window as unknown as { mindalDebug: { attaches(s: string): number | null } }).mindalDebug.attaches(id), session);

test('a light theme is the window background from the start; a theme change brings a new snapshot', async () => {
  const dataDir = tempDir('mindal-e2e-');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'settings.yaml'), 'terminal:\n  theme: light\n');
  launched = await launchApp({ dataDir });
  const { app, window } = launched;
  try {
    // Main makes the window with the theme's background and gives it to the page before app.state.
    expect(await window.evaluate(() => (window as unknown as { mindal: { terminalBackground: string | null } }).mindal.terminalBackground)).toBe('#ffffff');
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getBackgroundColor())).toBe('#FFFFFF');
    const session = await readySelectedSession(launched);
    expect(await terminalLook(window, session)).toMatchObject({ background: '#ffffff' });
    // A theme change: the window's background follows, and the shown terminal takes a new snapshot
    // (it sets the colours the program set again, on top of the new theme).
    const before = (await attaches(launched, session))!;
    expect((await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'dark'])).code).toBe(0);
    await expect.poll(() => terminalLook(window, session)).toMatchObject({ background: '#1e1e1e' });
    await expect.poll(() => attaches(launched!, session)).toBeGreaterThan(before);
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getBackgroundColor())).toBe('#1E1E1E');
    await expectTerminalText(window, session, PROMPT_AT_END);
  } finally {
    await launched.close();
    launched = null;
    removeTempDir(dataDir);
  }
});

test('Cmd/Ctrl =, - and 0 zoom the terminal text; a new terminal.font-size ends the zoom', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const session = await readySelectedSession(launched);
  const sidebarFont = await window.evaluate(() => getComputedStyle(document.querySelector('.session')!).fontSize);
  // Text on the shell's line, which the zoom keys must leave as it is (Ctrl+- is readline's undo).
  await window.keyboard.type('abc');
  const typed = new RegExp(`${PROMPT}abc$`);
  await expectTerminalText(window, session, typed);
  await window.keyboard.press(`${mod}+Equal`);
  // "+" as users press it: Shift+= zooms in too.
  await window.keyboard.press(`${mod}+Shift+Equal`);
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontSize: 15 });
  await screenshot(window, 'terminal-look-zoomed');
  // The sidebar keeps its size; the keys never reach the shell.
  expect(await window.evaluate(() => getComputedStyle(document.querySelector('.session')!).fontSize)).toBe(sidebarFont);
  expect(await terminalText(window, session)).toMatch(typed);
  await window.keyboard.press(`${mod}+Minus`);
  await window.keyboard.press(`${mod}+Minus`);
  await window.keyboard.press(`${mod}+Minus`);
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontSize: 12 });
  expect(await terminalText(window, session)).toMatch(typed);
  await window.keyboard.press(`${mod}+Digit0`);
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontSize: 13 });

  // The zoom applies to every terminal, also one opened later.
  await window.keyboard.press(`${mod}+Equal`);
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontSize: 14 });
  const created = await mindal(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'second']);
  expect(created, created.stderr).toMatchObject({ code: 0 });
  const second = created.stdout.trim();
  await window.locator('.session', { hasText: 'second' }).click();
  await expect.poll(() => terminalLook(window, second)).toMatchObject({ fontSize: 14 });

  // A new terminal.font-size ends the zoom.
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.font-size', '18'])).code).toBe(0);
  await expect.poll(() => terminalLook(window, second)).toMatchObject({ fontSize: 18 });
  await window.locator('.session').first().click();
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontSize: 18 });
  expect(await window.evaluate(() => document.querySelectorAll('.error-bar:not([hidden])').length)).toBe(0);
});
