import { expect, test } from '@playwright/test';
import { CommunicationType } from '@window/contracts';
import { reportScan } from '../helpers/api-client';
import { EndpointDevice } from '../helpers/endpoint-device';
import { randomHash } from '../helpers/random';
import { ENDPOINTS_PAGE_CONTENT as CONTENT } from '../object-repository/application-content/endpoints-page-content';
import { SEEDED_MALICIOUS_HASHES } from '../object-repository/test-data/hashes';
import { EndpointsPage } from '../pages/endpoints-page';

const { EICAR_MD5 } = SEEDED_MALICIOUS_HASHES;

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
    await endpoints.eventually(() => expect(endpoints.threatsButton(device.uuid, 1)).toBeVisible());
    await expect(endpoints.row(device.uuid)).toContainText(CommunicationType.Rest);

    await endpoints.openThreats(device.uuid);
    await expect(endpoints.threatRow(EICAR_MD5)).toContainText(CONTENT.THREAT_PENDING);

    device.send({
      type: 'terminate_result',
      commandId: terminate.commandId,
      scanId,
      results: [{ hash: EICAR_MD5, status: 'eliminated' }],
    });
    await expect(device.next('ack')).resolves.toEqual({ type: 'ack', ref: terminate.commandId });

    // The dialog keeps polling while open.
    await expect(endpoints.threatRow(EICAR_MD5)).toContainText(CONTENT.THREAT_ELIMINATED, {
      timeout: 20_000,
    });
    await endpoints.closeThreats();
    // The answer arrived over TCP, so that is the last communication now.
    await endpoints.eventually(() =>
      expect(endpoints.row(device.uuid)).toContainText(CommunicationType.Tcp),
    );
  });

  test('a clean report resets the threat count to 0', async ({ page, request }) => {
    const endpoints = new EndpointsPage(page);
    await reportScan(request, { endpointUuid: device.uuid, hashes: [EICAR_MD5] });
    await device.next('terminate');

    await endpoints.goto();
    await endpoints.eventually(() => expect(endpoints.threatsButton(device.uuid, 1)).toBeVisible());

    await reportScan(request, { endpointUuid: device.uuid, hashes: [randomHash()] });

    await endpoints.eventually(() =>
      expect(endpoints.threatsButton(device.uuid, 0)).toHaveText(CONTENT.ZERO_THREATS),
    );
    await endpoints.openThreats(device.uuid);
    await expect(endpoints.threatsDialog).toContainText(CONTENT.NO_THREATS_IN_LAST_SCAN);
  });
});
