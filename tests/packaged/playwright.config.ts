import { defineConfig } from '@playwright/test';

// `npm run test:packaged`: the smoke check of the packaged app (`npm run dist` first). Not part of
// `npm run test:e2e`, which runs the app from `out/`.
export default defineConfig({
  testDir: '.',
  testMatch: 'smoke.spec.ts',
  outputDir: '../../test-results/packaged-artifacts',
  timeout: 90_000,
  workers: 1,
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
  },
});
