import { expect, test } from '@playwright/test';
import { EICAR_MD5, reportScan, requestScan } from '../support/api';
import { EndpointDevice } from '../support/endpoint-device';
import { EndpointsPage } from '../support/pages';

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

    await expect(page.getByText(/^Scan sent to/)).toBeVisible();
    const scan = await device.next('scan');

    // The answer goes over REST and names the command it answers.
    await reportScan(request, {
      endpointUuid: device.uuid,
      commandId: scan.commandId,
      hashes: [EICAR_MD5],
    });
    await endpoints.eventually(() =>
      expect(
        endpoints.row(device.uuid).getByRole('button', { name: 'Show 1 threats' }),
      ).toBeVisible(),
    );

    // Answered, so the next request queues a new scan instead of reusing it.
    await expect
      .poll(async () => (await requestScan(request, device.uuid)).alreadyPending, {
        timeout: 15_000,
      })
      .toBe(false);
    await device.disconnect();
  });

  test('scans for a disconnected endpoint wait, are merged, and go out when it connects', async ({
    page,
    request,
  }) => {
    const endpoints = new EndpointsPage(page);
    const device = new EndpointDevice();
    await reportScan(request, { endpointUuid: device.uuid });
    await endpoints.goto();
    await endpoints.eventually(() => expect(endpoints.row(device.uuid)).toBeVisible());

    await endpoints.requestScan(device.uuid);
    await expect(page.getByText(/^Scan queued for/)).toBeVisible();
    await endpoints.requestScan(device.uuid);
    await expect(page.getByText(/^A scan is already waiting/)).toBeVisible();

    await device.connect();

    const scan = await device.next('scan');
    expect(scan.commandId).toEqual(expect.any(String));
    // Only one scan was queued.
    await page.waitForTimeout(1_000);
    expect(device.received('scan')).toEqual([]);
    await device.disconnect();
  });
});
