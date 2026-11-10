import { expect, test } from '@playwright/test';
import { EICAR_MD5, randomHash, reportScan } from '../support/api';
import { EndpointDevice } from '../support/endpoint-device';
import { EndpointsPage } from '../support/pages';

test.describe('threat detection and elimination', () => {
  let device: EndpointDevice;

  test.beforeEach(async () => {
    device = new EndpointDevice();
    await device.connect();
  });

  test.afterEach(async () => {
    await device.disconnect();
  });

  test('a malicious hash in a REST report becomes a threat that is terminated over TCP', async ({
    page,
    request,
  }) => {
    const endpoints = new EndpointsPage(page);
    const scanId = await reportScan(request, {
      endpointUuid: device.uuid,
      hashes: [randomHash(), EICAR_MD5.toUpperCase()],
    });

    // Window pushes `terminate` with just the malicious file.
    const terminate = await device.next('terminate');
    expect(terminate).toMatchObject({ scanId, hashes: [EICAR_MD5] });

    await endpoints.goto();
    await endpoints.eventually(() =>
      expect(
        endpoints.row(device.uuid).getByRole('button', { name: 'Show 1 threats' }),
      ).toBeVisible(),
    );
    await expect(endpoints.row(device.uuid)).toContainText('REST');

    const dialog = await endpoints.openThreats(device.uuid);
    await expect(dialog.getByRole('row').filter({ hasText: EICAR_MD5 })).toContainText('Pending');

    device.send({
      type: 'terminate_result',
      commandId: terminate.commandId,
      scanId,
      results: [{ hash: EICAR_MD5, status: 'eliminated' }],
    });
    await expect(device.next('ack')).resolves.toEqual({ type: 'ack', ref: terminate.commandId });

    // The dialog keeps polling while open.
    await expect(dialog.getByRole('row').filter({ hasText: EICAR_MD5 })).toContainText(
      'Eliminated',
      { timeout: 20_000 },
    );
    await dialog.getByRole('button', { name: 'Close' }).click();
    // The answer arrived over TCP, so that is the last communication now.
    await endpoints.eventually(() => expect(endpoints.row(device.uuid)).toContainText('TCP'));
  });

  test('a clean report resets the threat count to 0', async ({ page, request }) => {
    const endpoints = new EndpointsPage(page);
    await reportScan(request, { endpointUuid: device.uuid, hashes: [EICAR_MD5] });
    await device.next('terminate');

    await endpoints.goto();
    await endpoints.eventually(() =>
      expect(
        endpoints.row(device.uuid).getByRole('button', { name: 'Show 1 threats' }),
      ).toBeVisible(),
    );

    await reportScan(request, { endpointUuid: device.uuid, hashes: [randomHash()] });

    await endpoints.eventually(() =>
      expect(endpoints.row(device.uuid).getByRole('button', { name: 'Show threats' })).toHaveText(
        '0',
      ),
    );
    const dialog = await endpoints.openThreats(device.uuid);
    await expect(dialog).toContainText('No malicious files in the last scan.');
  });
});
