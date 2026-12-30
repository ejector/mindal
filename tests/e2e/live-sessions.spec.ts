// Programs go on while the app is gone: the app is killed and launched again on the same data
// folder, and its sessions are there as they are.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { endHosts } from '../leftovers';
import {
  expectTerminalText,
  killApp,
  launchApp,
  mindal,
  mindalJson,
  PROMPT_AT_END_WRAPPED,
  readySelectedSession,
  removeTempDir,
  screenshot,
  sessionRow,
  shownPanes,
  tempDir,
  terminalSize,
  terminalText,
  typeCommand,
  windows,
  type LaunchedApp,
} from './helpers';

const VIM = '/usr/bin/vim';

let launched: LaunchedApp | null = null;
let dataDir = '';

test.beforeEach(() => {
  dataDir = tempDir('mindal-e2e-live-');
});

test.afterEach(async () => {
  try {
    await launched?.close();
    // Where a test failed between the kill and the next launch.
    if (!launched) await endHosts(dataDir);
  } finally {
    launched = null;
    removeTempDir(dataDir);
  }
});

/** The app is killed, and some time later there is a new one. */
async function comeBack(between: () => void = () => {}): Promise<LaunchedApp> {
  await killApp(launched!);
  launched = null;
  // No Mindal is there.
  expect((await mindal(dataDir, ['workspace', 'list'])).code).toBe(4);
  between();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  launched = await launchApp({ dataDir });
  await expect(launched.window.locator('.session.selected')).toBeVisible({ timeout: 15_000 });
  return launched;
}

/**
 * What the terminal shows now. A full-screen program has rows above that when the window became
 * smaller before it started (xterm.js keeps them), as it does at every start on a small display.
 */
async function screenText(window: Page, session: string): Promise<string> {
  const { rows } = (await terminalSize(window, session))!;
  return (await terminalText(window, session)).split('\n').slice(-rows).join('\n');
}

const home = (file: string): string => join(dataDir, 'home', file);
const ticks = (text: string): number[] => [...text.matchAll(/^tick (\d+) *$/gm)].map((match) => Number(match[1]));

test('a counter goes on without a gap after the app was killed, with its status, message, title and split', async () => {
  launched = await launchApp({ dataDir });
  const shell = await readySelectedSession(launched);
  writeFileSync(home('count.cjs'), "process.stdout.write('\\x1b]0;counting\\x07');\nlet n = 0;\nsetInterval(() => console.log(`tick ${++n}`), 50);\n");
  const pane = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--split-of', shell, '--name', 'beside']);
  await expect.poll(() => shownPanes(launched!.window)).toEqual([shell, pane.id]);
  await launched.window.locator(`.pane[data-session="${shell}"] .xterm-screen`).click();
  await typeCommand(launched, 'node count.cjs');
  await expectTerminalText(launched.window, shell, /^tick 10 *$/m, 20_000);
  expect((await mindal(dataDir, ['status', 'set', shell, 'working', '--msg', 'counting on'])).code).toBe(0);
  const bar = JSON.stringify([{ type: 'text', text: 'a bar' }]);
  expect((await mindal(dataDir, ['bar', 'set', shell, '--items', bar])).code).toBe(0);
  const find = async (): Promise<Session> => (await mindalJson<Session[]>(dataDir, ['session', 'list'])).find((s) => s.id === shell)!;
  await expect.poll(async () => (await find()).title).toBe('counting');
  const before = await find();
  await screenshot(launched.window, 'live-sessions-before');
  // The split and the names are saved with a delay.
  await expect.poll(() => readFileSync(join(dataDir, 'state.json'), 'utf8')).toContain(pane.id);
  const seen = ticks(await terminalText(launched.window, shell)).length;

  const { window } = await comeBack();
  await expect.poll(async () => ticks(await terminalText(window, shell)).length, { timeout: 15_000 }).toBeGreaterThan(seen + 20);
  await screenshot(window, 'live-sessions-after');
  const text = await terminalText(window, shell);
  const numbers = ticks(text);
  expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  expect(text).not.toContain('──');
  expect(await find()).toEqual(before);
  expect(await shownPanes(window)).toEqual([shell, pane.id]);
  await expect(window.locator('.session.selected')).toContainText('counting on');
  // It still takes input: Ctrl+C ends it.
  await window.locator(`.pane[data-session="${shell}"] .xterm-screen`).click();
  await window.keyboard.press('Control+C');
  await expectTerminalText(window, shell, PROMPT_AT_END_WRAPPED);
  await typeCommand(launched!, 'echo still-here');
  await expectTerminalText(window, shell, /^still-here *$/m);
});

test('vim looks the same after the app was killed and takes input', async () => {
  test.skip(windows || !existsSync(VIM), 'no vim');
  launched = await launchApp({ dataDir });
  const shell = await readySelectedSession(launched);
  writeFileSync(home('notes.txt'), Array.from({ length: 80 }, (_, i) => `line ${i + 1} — größer ✓\n`).join(''));
  await typeCommand(launched, `${VIM} -N -u NONE -i NONE -c 'set nu ruler showmode' notes.txt`);
  await expectTerminalText(launched.window, shell, /line 5 — größer ✓/);
  await launched.window.keyboard.type('12Gofrom before');
  await expectTerminalText(launched.window, shell, /13 from before[^]*-- INSERT --/);
  const before = await screenText(launched.window, shell);
  await screenshot(launched.window, 'live-sessions-vim-before');

  const { window } = await comeBack();
  await expect.poll(() => screenText(window, shell), { timeout: 15_000 }).toBe(before);
  await screenshot(window, 'live-sessions-vim-after');
  await window.locator(`.pane[data-session="${shell}"] .xterm-screen`).click();
  await window.keyboard.type(' and after');
  await expectTerminalText(window, shell, /13 from before and after/);
  await window.keyboard.press('Escape');
  await typeCommand(launched!, ':wq');
  // The screen of the shell from before it is back.
  await expectTerminalText(window, shell, /^\$ \/usr\/bin\/vim[^]*\n\$ $/);
  expect(readFileSync(home('notes.txt'), 'utf8').split('\n')[12]).toBe('from before and after');
});

test('a program that ended while the app was gone shows its exit once', async () => {
  launched = await launchApp({ dataDir });
  await readySelectedSession(launched);
  writeFileSync(home('wait.cjs'), "console.log('waiting');\nsetInterval(() => require('fs').existsSync('go') && (console.log('last words'), process.exit(7)), 50);\n");
  const { id } = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'worker', '--exec', 'node wait.cjs']);
  const read = async (): Promise<string> => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', id])).text;
  await expect.poll(read, { timeout: 15_000 }).toMatch(/^waiting/);
  await expect.poll(() => readFileSync(join(dataDir, 'state.json'), 'utf8')).toContain(id);

  // Twice: what is shown already does not come again.
  for (const between of [() => writeFileSync(home('go'), ''), () => {}]) {
    const { window } = await comeBack(between);
    const waited = await mindalJson<{ exitCode: number }>(dataDir, ['session', 'wait', id, '--exit', '--timeout', '10']);
    expect(waited).toMatchObject({ exitCode: 7 });
    await sessionRow(window, 'worker').click();
    await expectTerminalText(window, id, /^waiting *\nlast words *\n+\[Session exited \(code 7\)\]\s*$/);
  }
  await screenshot(launched!.window, 'live-sessions-exit');
});
