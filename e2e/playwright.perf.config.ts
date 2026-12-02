import { defineConfig } from '@playwright/test';
import { PERF_PROFILE } from './perf/config/profiles';
import base from './playwright.config';

/**
 * Client performance runs (`npm run test:perf`), kept apart from the E2E suite: one worker, so
 * tests do not compete for the CPU they measure, and no traces, which cost CPU themselves.
 */
export default defineConfig({
  ...base,
  testDir: './perf/specs',
  testMatch: '**/*.perf.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  outputDir: 'perf-results',
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'perf-report' }]],
  // Full Chromium in new headless mode: the default headless shell reports no paint timings
  // (FCP, LCP) and draws no animation frames.
  use: { ...base.use, channel: 'chromium', trace: 'off' },
  projects: [{ name: 'chromium', use: { ...PERF_PROFILE.DEVICE } }],
});
