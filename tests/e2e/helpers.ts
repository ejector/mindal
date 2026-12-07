// Shared E2E helpers: launch the built app in an isolated temp data folder.
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { sanitizedEnv } from '../test-env';

// Playwright loads tests as CommonJS here (no "type": "module"), so `__dirname` is used.
export const repoRoot = join(__dirname, '..', '..');
export const screenshotDir = join(repoRoot, 'test-results', 'screenshots');

export interface LaunchedApp {
  app: ElectronApplication;
  window: Page;
  dataDir: string;
  close(): Promise<void>;
}

/** Environment for the app: the test's own data folder, no variables leaked from a parent Mindal, Claude Code or dev server. */
export function isolatedEnv(dataDir: string): Record<string, string> {
  const env = sanitizedEnv();
  env.MINDAL_DATA_DIR = dataDir;
  env.MINDAL_TEST_AUTO_CONFIRM = '1';
  return env;
}

export async function launchApp(options: { dataDir?: string } = {}): Promise<LaunchedApp> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'mindal-e2e-'));
  const removeDataDir = () => {
    if (!options.dataDir) rmSync(dataDir, { recursive: true, force: true });
  };
  let app: ElectronApplication;
  try {
    app = await electron.launch({ args: [repoRoot], env: isolatedEnv(dataDir) });
  } catch (error) {
    removeDataDir();
    throw error;
  }
  let window: Page;
  try {
    window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');
  } catch (error) {
    await app.close().catch(() => {});
    removeDataDir();
    throw error;
  }
  return {
    app,
    window,
    dataDir,
    async close() {
      await app.close();
      removeDataDir();
    },
  };
}

export async function screenshot(window: Page, name: string): Promise<void> {
  mkdirSync(screenshotDir, { recursive: true });
  await window.screenshot({ path: join(screenshotDir, `${name}.png`) });
}
