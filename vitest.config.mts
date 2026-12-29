import { defineConfig } from 'vitest/config';
import { pageScriptVite } from './scripts/page-script.mjs';

// Imports ending in `?page-script`, as in electron.vite.config.ts.
const plugins = [pageScriptVite()];

export default defineConfig({
  test: {
    projects: [
      {
        plugins,
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
          // The Windows CI runners are slow with many small files; a test that times out goes on
          // running and spoils the ones after it.
          testTimeout: process.platform === 'win32' ? 20_000 : 5_000,
        },
      },
      {
        plugins,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts', 'tests/scenario/**/*.test.ts'],
          globalSetup: ['tests/integration/global-setup.ts'],
          environment: 'node',
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        // Opt-in tests against the real `claude` (MINDAL_REAL_CLAUDE=1): `npm run test:real-claude`.
        // `npm test` runs only the unit and integration projects.
        plugins,
        test: {
          name: 'real-claude',
          include: ['tests/real-claude/**/*.test.ts'],
          // One starts a Claude supervisor, and each skips itself while one runs.
          fileParallelism: false,
          globalSetup: ['tests/integration/global-setup.ts'],
          environment: 'node',
          testTimeout: 300_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
