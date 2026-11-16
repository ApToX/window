import { defineConfig, devices } from '@playwright/test';
import { BASE_URL } from './object-repository/test-data/urls';

/**
 * End-to-end tests against the running stack (`docker compose up -d --build`, simulator off).
 * Each test registers its own endpoints with fresh UUIDs, so tests can share one stack.
 */
export default defineConfig({
  testDir: './specs',
  globalSetup: './global-setup.ts',
  timeout: 60_000,
  // The UI polls every 10 s; tests click Refresh, but give eventual consistency some room.
  expect: { timeout: 15_000 },
  fullyParallel: true,
  workers: 2,
  retries: process.env.CI ? 1 : 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
