import { expect, test } from '@playwright/test';
import { reportScan, requestScan } from '../helpers/api-client';
import { EndpointDevice } from '../helpers/endpoint-device';
import { ENDPOINTS_PAGE_CONTENT as CONTENT } from '../object-repository/application-content/endpoints-page-content';
import { SEEDED_MALICIOUS_HASHES } from '../object-repository/test-data/hashes';
import { EndpointsPage } from '../pages/endpoints-page';

const { EICAR_MD5 } = SEEDED_MALICIOUS_HASHES;

test.describe('on-demand scans', () => {
  test('a scan requested in the UI reaches the endpoint over TCP and is answered over REST', async ({
    page,
    request,
  }) => {
    const endpoints = new EndpointsPage(page);
    const device = new EndpointDevice();
    await device.connect();
    await endpoints.goto();
    await endpoints.eventually(() => expect(endpoints.connectedIcon(device.uuid)).toBeVisible());

    await endpoints.requestScan(device.uuid);

    await expect(page.getByText(CONTENT.SCAN_SENT_NOTICE)).toBeVisible();
    const scan = await device.next('scan');

    // The answer goes over REST and names the command it answers.
    await reportScan(request, {
      endpointUuid: device.uuid,
      commandId: scan.commandId,
      hashes: [EICAR_MD5],
    });
    await endpoints.eventually(() => expect(endpoints.threatsButton(device.uuid, 1)).toBeVisible());
    // The answer closes the pending scan, so it can be requested again.
    await endpoints.eventually(() => expect(endpoints.scanButton(device.uuid)).toBeEnabled());

    // Answered, so the next request queues a new scan (`alreadyPending` false).
    await expect
      .poll(async () => (await requestScan(request, device.uuid)).alreadyPending, {
        timeout: 15_000,
      })
      .toBe(false);
    await device.disconnect();
  });

  test('scans for a disconnected endpoint wait, are merged, and go out when it connects', async ({
    page,
    browser,
    request,
  }) => {
    const endpoints = new EndpointsPage(page);
    const device = new EndpointDevice();
    await reportScan(request, { endpointUuid: device.uuid });
    await endpoints.goto();
    await endpoints.eventually(() => expect(endpoints.row(device.uuid)).toBeVisible());

    await endpoints.requestScan(device.uuid);
    await expect(page.getByText(CONTENT.SCAN_QUEUED_NOTICE)).toBeVisible();
    await expect(endpoints.scanButton(device.uuid)).toBeDisabled();
    expect((await requestScan(request, device.uuid)).alreadyPending).toBe(true);

    // Another user sees the waiting scan and cannot request a second one.
    const otherUsersPage = await browser.newPage();
    try {
      const otherUsersEndpoints = new EndpointsPage(otherUsersPage);
      await otherUsersEndpoints.goto();
      await otherUsersEndpoints.eventually(() =>
        expect(otherUsersEndpoints.row(device.uuid)).toContainText(CONTENT.SCAN_QUEUED_STATUS),
      );
      await expect(otherUsersEndpoints.scanButton(device.uuid)).toBeDisabled();
    } finally {
      await otherUsersPage.close();
    }

    await device.connect();

    const scan = await device.next('scan');
    expect(scan.commandId).toEqual(expect.any(String));
    // Proving that no second scan arrives needs a short wait: absence has no event to wait for.
    await page.waitForTimeout(1_000);
    expect(device.received('scan')).toEqual([]);
    await device.disconnect();
  });
});
