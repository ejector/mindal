// Shared E2E helpers: launch the built app in an isolated temp data folder.
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';

// Playwright loads tests as CommonJS here (no "type": "module"), so `__dirname` is used.
export const repoRoot = join(__dirname, '..', '..');
export const screenshotDir = join(repoRoot, 'test-results', 'screenshots');

export interface LaunchedApp {
  app: ElectronApplication;
  window: Page;
  dataDir: string;
  close(): Promise<void>;
}

/** Environment for the app: the test's own data folder, no variables leaked from a parent Mindal or Claude Code. */
export function isolatedEnv(dataDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === 'ELECTRON_RUN_AS_NODE' || key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_') || key.startsWith('MINDAL_')) continue;
    env[key] = value;
  }
  env.MINDAL_DATA_DIR = dataDir;
  env.MINDAL_TEST_AUTO_CONFIRM = '1';
  return env;
}

export async function launchApp(options: { dataDir?: string } = {}): Promise<LaunchedApp> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'mindal-e2e-'));
  const app = await electron.launch({ args: [repoRoot], env: isolatedEnv(dataDir) });
  const window = await app.firstWindow();
  await window.waitForLoadState('domcontentloaded');
  return {
    app,
    window,
    dataDir,
    async close() {
      await app.close();
      if (!options.dataDir) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export async function screenshot(window: Page, name: string): Promise<void> {
  mkdirSync(screenshotDir, { recursive: true });
  await window.screenshot({ path: join(screenshotDir, `${name}.png`) });
}
