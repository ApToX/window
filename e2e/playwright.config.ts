import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against the running stack (`docker compose up -d --build`, simulator off).
 * Each test registers its own endpoints with fresh UUIDs, so tests can share one stack.
 */
export default defineConfig({
  testDir: './tests',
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
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8080',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
