import {
  changeEveryRowOnRefresh,
  changeSomeRowsOnRefresh,
  removeSeededHashes,
  seedEndpointWithThreats,
} from '../../../helpers/perf-setup';
import { EndpointsPage } from '../../../pages/endpoints-page';
import { PERF_PROFILE } from '../../config/profiles';
import { BUDGET, expectWithinBudget } from '../../config/thresholds';
import { expect, test } from '../../metrics/perf-probe';

test.describe('threats dialog', () => {
  test(`threats dialog with ${PERF_PROFILE.THREATS_TO_SEED} threats`, async ({
    page,
    request,
    probe,
  }) => {
    test.setTimeout(420_000); // seeding adds THREATS_TO_SEED hashes through the API
    const seeded = await seedEndpointWithThreats(request, PERF_PROFILE.THREATS_TO_SEED);

    try {
      await changeEveryRowOnRefresh(page);
      const endpoints = new EndpointsPage(page);
      await endpoints.goto();
      await endpoints.showRowsPerPage(100);

      const open = await probe.measure('open dialog', async () => {
        await endpoints.openThreats(seeded.endpointUuid);
        await endpoints.threatsTableRows.first().waitFor();
      });
      expectWithinBudget(open, { wallMs: BUDGET.openDialogMs });

      const polling = await probe.measure(
        `poll with dialog open, ${PERF_PROFILE.POLLING_MS / 1000} s`,
        undefined,
        PERF_PROFILE.POLLING_MS,
      );
      expectWithinBudget(polling, { cpuPct: BUDGET.pollingCpuPct });

      const nextPage = await probe.measure('next page', () => endpoints.showNextThreatsPage(), 500);
      expectWithinBudget(nextPage, { wallMs: BUDGET.openDialogMs });

      const hover = await probe.measure('hover a timestamp', async () => {
        await endpoints.hoverFirstThreatTime();
        await expect(page.getByRole('tooltip').last()).toBeVisible();
      });
      expectWithinBudget(hover, { wallMs: BUDGET.hoverTooltipMs });
    } finally {
      await removeSeededHashes(request, seeded.hashes);
    }
  });

  // Typical polling: the list behind the dialog changes a little, the dialog's threats not at all.
  test(`threats dialog showing 100 of ${PERF_PROFILE.THREATS_TO_SEED} threats, 3 rows changing on each refresh`, async ({
    page,
    request,
    probe,
  }) => {
    test.setTimeout(420_000);
    const seeded = await seedEndpointWithThreats(request, PERF_PROFILE.THREATS_TO_SEED);

    try {
      await changeSomeRowsOnRefresh(page, 3);
      const endpoints = new EndpointsPage(page);
      await endpoints.goto();
      await endpoints.showRowsPerPage(100);

      const open = await probe.measure('open dialog, 100 threats', async () => {
        await endpoints.openThreats(seeded.endpointUuid);
        await endpoints.showThreatsPerPage(100);
      });
      expectWithinBudget(open, { wallMs: BUDGET.openDialogMs });

      const polling = await probe.measure(
        `poll with dialog open, 3 rows changing, ${PERF_PROFILE.POLLING_MS / 1000} s`,
        undefined,
        PERF_PROFILE.POLLING_MS,
      );
      expectWithinBudget(polling, { cpuPct: BUDGET.pollingCpuPct });

      const close = await probe.measure('close dialog', async () => {
        await endpoints.closeThreats();
        await expect(endpoints.threatsDialog).toBeHidden();
      });
      expectWithinBudget(close, { wallMs: BUDGET.openDialogMs });
    } finally {
      await removeSeededHashes(request, seeded.hashes);
    }
  });
});
