import { MaliciousHashesPage } from '../../../pages/malicious-hashes-page';
import { PERF_PROFILE } from '../../config/profiles';
import { BUDGET, expectWithinBudget } from '../../config/thresholds';
import { test } from '../../metrics/perf-probe';

test.describe('malicious hashes polling', () => {
  test('malicious hashes list, 100 rows', async ({ page, probe }) => {
    const hashes = new MaliciousHashesPage(page);

    await probe.measure('open malicious hashes tab', () => hashes.goto(), 1000);
    await probe.measure('show 100 rows', () => hashes.showRowsPerPage(100), 1000);
    const polling = await probe.measure(
      `poll for ${PERF_PROFILE.POLLING_MS / 1000} s`,
      undefined,
      PERF_PROFILE.POLLING_MS,
    );

    expectWithinBudget(polling, { cpuPct: BUDGET.pollingCpuPct });
  });
});
