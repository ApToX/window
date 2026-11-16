import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { removeMaliciousHash, reportScan } from '../helpers/api-client';
import { randomHash } from '../helpers/random';
import { EndpointsPage } from '../pages/endpoints-page';
import { MaliciousHashesPage } from '../pages/malicious-hashes-page';
import { type PhaseReport, PerfProbe } from './probe';

/** Long enough for three of the UI's 10 s refreshes. */
const POLLING_MS = 30_000;
const THREATS = Number(process.env.PERF_THREATS ?? 1000);

/**
 * Upper limits per phase. Generous on purpose: they catch regressions (the pre-fix UI used
 * 14–33 % CPU while polling, with 1–3 s freezes), not machine-to-machine noise.
 */
const BUDGET = {
  pollingCpuPct: 10,
  // A single worst task or frame varies 2× between runs on a busy machine; CPU % is steadier.
  maxLongTaskMs: 1000,
  maxFrameMs: 1000,
  openDialogMs: 1500,
  lcpMs: 2500,
  cls: 0.1,
};

function expectWithin(report: PhaseReport, budget: { cpuPct?: number; wallMs?: number }): void {
  const label = report.phase;
  if (budget.cpuPct !== undefined) {
    expect.soft(report.cpu.busyPct, `${label}: CPU %`).toBeLessThan(budget.cpuPct);
  }
  if (budget.wallMs !== undefined) {
    expect.soft(report.wallMs, `${label}: duration`).toBeLessThan(budget.wallMs);
  }
  expect.soft(report.longTasks.maxMs, `${label}: longest task`).toBeLessThan(BUDGET.maxLongTaskMs);
  expect.soft(report.frames.maxMs, `${label}: longest frame`).toBeLessThan(BUDGET.maxFrameMs);
  expect.soft(report.network.failed, `${label}: failed requests`).toBe(0);
}

/**
 * Worst case for polling: every refresh changes every row, so nothing can be skipped. Done in
 * the network layer, so the app runs unmodified.
 */
async function changeEveryRowOnRefresh(page: Page): Promise<void> {
  await page.route(/\/api\/endpoints\?/, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { items: { lastSeenAt: string }[] };
    for (const item of body.items) {
      item.lastSeenAt = new Date(Date.now() - Math.random() * 600_000).toISOString();
    }
    await route.fulfill({ response, json: body });
  });
}

async function showRowsPerPage(page: Page, rows: number): Promise<void> {
  await page.getByRole('combobox').first().click();
  await page.getByRole('option', { name: String(rows), exact: true }).click();
  await expect(page.getByRole('combobox').first()).toHaveText(String(rows));
  // The new page is fetched and rendered once the network is quiet (refreshes are 10 s apart).
  await page.waitForLoadState('networkidle');
}

/** Adds `count` malicious hashes and an endpoint whose last scan found all of them. */
async function seedEndpointWithThreats(request: APIRequestContext, count: number) {
  const hashes = Array.from({ length: count }, randomHash);
  await inBatches(hashes, (hash) =>
    request
      .post('/api/malicious-hashes', { data: { hash, description: 'perf-test' } })
      .then((response) => expect(response.ok(), `add ${hash}`).toBe(true)),
  );
  const uuid = randomUUID();
  // hash-analyzer reloads its list asynchronously; report again until the scan sees all of it.
  await expect(async () => {
    await reportScan(request, { endpointUuid: uuid, hashes });
    await expect
      .poll(async () => {
        const response = await request.get(`/api/endpoints/${uuid}/threats?page=1&pageSize=1`);
        return response.ok() ? ((await response.json()) as { total: number }).total : 0;
      })
      .toBe(count);
  }).toPass({ timeout: 120_000 });
  return { uuid, hashes };
}

/** Runs `run` on 25 items at a time, so seeding stays fast without flooding the API. */
async function inBatches<T>(items: T[], run: (item: T) => Promise<unknown>): Promise<void> {
  const batchSize = 25;
  for (let start = 0; start < items.length; start += batchSize) {
    const batch = items.slice(start, start + batchSize);
    await Promise.all(batch.map(run));
  }
}

test.describe('client performance', () => {
  let probe: PerfProbe;

  test.beforeEach(async ({ page }) => {
    probe = await PerfProbe.attach(page);
  });

  test.afterEach(async ({}, testInfo) => {
    console.log(`\n${testInfo.title}`);
    console.table(probe.table());
    await testInfo.attach('perf.json', {
      body: JSON.stringify(probe.reports, null, 2),
      contentType: 'application/json',
    });
  });

  test('initial load', async ({ page }) => {
    await probe.measure('load home page', () => page.goto('/', { waitUntil: 'networkidle' }));
    const load = await probe.loadTimings();
    console.log('load timings', load);

    expect.soft(load.lcpMs ?? Infinity, 'LCP').toBeLessThan(BUDGET.lcpMs);
    expect.soft(load.cls, 'CLS').toBeLessThan(BUDGET.cls);
  });

  test('endpoints list, 100 rows, every row changing on each refresh', async ({ page }) => {
    await changeEveryRowOnRefresh(page);
    const endpoints = new EndpointsPage(page);
    await probe.measure('open endpoints tab', () => endpoints.goto(), 1000);
    await probe.measure('show 100 rows', () => showRowsPerPage(page, 100), 1000);
    const polling = await probe.measure('poll for 30 s', undefined, POLLING_MS);

    expectWithin(polling, { cpuPct: BUDGET.pollingCpuPct });
    expect.soft(polling.network.requests, 'one list request per refresh').toBeLessThanOrEqual(4);
  });

  test(`threats dialog with ${THREATS} threats`, async ({ page, request }) => {
    test.setTimeout(420_000); // seeding adds THREATS hashes through the API
    const seeded = await seedEndpointWithThreats(request, THREATS);
    try {
      await measureThreatsDialog(page, seeded.uuid);
    } finally {
      await inBatches(seeded.hashes, (hash) => removeMaliciousHash(request, hash));
    }
  });

  async function measureThreatsDialog(page: Page, uuid: string): Promise<void> {
    await changeEveryRowOnRefresh(page);
    const endpoints = new EndpointsPage(page);
    await endpoints.goto();
    await showRowsPerPage(page, 100);

    const dialogRows = page.getByRole('table', { name: 'Detected threats' }).locator('tbody tr');
    const open = await probe.measure('open dialog', async () => {
      await endpoints.openThreats(uuid);
      await dialogRows.first().waitFor();
    });
    expectWithin(open, { wallMs: BUDGET.openDialogMs });

    const polling = await probe.measure('poll with dialog open, 30 s', undefined, POLLING_MS);
    expectWithin(polling, { cpuPct: BUDGET.pollingCpuPct });

    const next = await probe.measure(
      'next page',
      () => page.getByRole('button', { name: 'Go to next page' }).click(),
      500,
    );
    expectWithin(next, { wallMs: BUDGET.openDialogMs });

    const hover = await probe.measure('hover a timestamp', async () => {
      await dialogRows.first().locator('time').first().hover();
      await expect(page.getByRole('tooltip').last()).toBeVisible();
    });
    expectWithin(hover, { wallMs: 1000 });
  }

  test('malicious hashes list, 100 rows', async ({ page }) => {
    const hashes = new MaliciousHashesPage(page);
    await probe.measure('open malicious hashes tab', () => hashes.goto(), 1000);
    await probe.measure('show 100 rows', () => showRowsPerPage(page, 100), 1000);
    const polling = await probe.measure('poll for 30 s', undefined, POLLING_MS);

    expectWithin(polling, { cpuPct: BUDGET.pollingCpuPct });
  });
});
