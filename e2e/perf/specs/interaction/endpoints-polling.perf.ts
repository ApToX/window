import type { Page } from '@playwright/test';
import { changeEveryRowOnRefresh, changeSomeRowsOnRefresh } from '../../../helpers/perf-setup';
import { EndpointsPage } from '../../../pages/endpoints-page';
import { PERF_PROFILE } from '../../config/profiles';
import { BUDGET, expectWithinBudget } from '../../config/thresholds';
import { expect, type PerfProbe, test } from '../../metrics/perf-probe';

test.describe('endpoints polling', () => {
  test('endpoints list, 100 rows, every row changing on each refresh', async ({ page, probe }) => {
    await changeEveryRowOnRefresh(page);
    await pollHundredRows(page, probe);
  });

  test('endpoints list, 100 rows, 3 rows changing on each refresh', async ({ page, probe }) => {
    await changeSomeRowsOnRefresh(page, 3);
    await pollHundredRows(page, probe);
  });

  test('endpoints list, 100 rows, no row changing', async ({ page, probe }) => {
    await changeSomeRowsOnRefresh(page, 0);
    await pollHundredRows(page, probe);
  });
});

async function pollHundredRows(page: Page, probe: PerfProbe): Promise<void> {
  const endpoints = new EndpointsPage(page);

  await probe.measure('open endpoints tab', () => endpoints.goto(), 1000);
  await probe.measure('show 100 rows', () => endpoints.showRowsPerPage(100), 1000);
  const polling = await probe.measure(
    `poll for ${PERF_PROFILE.POLLING_MS / 1000} s`,
    undefined,
    PERF_PROFILE.POLLING_MS,
  );

  expectWithinBudget(polling, { cpuPct: BUDGET.pollingCpuPct });
  expect
    .soft(polling.network.requests, 'one list request per refresh')
    .toBeLessThanOrEqual(BUDGET.pollingListRequests);
}
