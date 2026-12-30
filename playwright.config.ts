import { defineConfig } from '@playwright/test';

// E2E tests launch the built Electron app (`npm run build` first; `npm run test:e2e` does it).
export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: 'test-results/e2e-artifacts',
  timeout: 60_000,
  workers: 1,
  // Fails when something that a test started still runs at the end.
  globalSetup: './tests/leftovers',
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
  },
});
