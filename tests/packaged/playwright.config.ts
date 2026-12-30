import { defineConfig } from '@playwright/test';

// `npm run test:packaged`: the smoke check of the packaged app and, in CI on Windows, of its
// installer (`npm run dist` first). Not part of `npm run test:e2e`, which runs the app from `out/`.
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
