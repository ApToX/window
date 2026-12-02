import { expect, type Locator } from '@playwright/test';

/** Clicks Refresh and re-checks `assertion` until it passes, so a test never waits for the polling interval. */
export async function refreshUntilPasses(
  refreshButton: Locator,
  assertion: () => Promise<void>,
  timeout = 20_000,
): Promise<void> {
  await expect(async () => {
    await refreshButton.click();
    await assertion();
  }).toPass({ timeout, intervals: [500, 1_000, 2_000] });
}
