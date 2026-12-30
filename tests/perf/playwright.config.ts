import { defineConfig } from '@playwright/test';

// `npm run perf`: the performance check against the built Electron app (`npm run build` first;
// the script does it). Not part of `npm run test:e2e`.
export default defineConfig({
  testDir: '.',
  testMatch: 'perf.spec.ts',
  outputDir: '../../test-results/perf-artifacts',
  timeout: 300_000,
  workers: 1,
  // Fails when something that a test started still runs at the end.
  globalSetup: '../leftovers',
  reporter: [['list']],
});
