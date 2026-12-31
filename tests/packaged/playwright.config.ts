import { defineConfig } from '@playwright/test';

// `npm run test:packaged`: the smoke test of the packaged app (`npm run dist` first), and an update
// with the installers to a second version (`npm run dist:next`; the ones that change the machine only
// in CI). Not part of `npm run test:e2e`, which runs the app from `out/`.
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  outputDir: '../../test-results/packaged-artifacts',
  timeout: 90_000,
  workers: 1,
  // Fails when something that a test started still runs at the end.
  globalSetup: '../leftovers',
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
  },
});
