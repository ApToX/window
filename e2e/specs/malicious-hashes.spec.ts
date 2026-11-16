import { expect, test } from '@playwright/test';
import { removeMaliciousHash, reportScan } from '../helpers/api-client';
import { EndpointDevice } from '../helpers/endpoint-device';
import { randomHash } from '../helpers/random';
import { MALICIOUS_HASHES_PAGE_CONTENT as CONTENT } from '../object-repository/application-content/malicious-hashes-page-content';
import { HASH_DESCRIPTIONS } from '../object-repository/test-data/hashes';
import { EndpointsPage } from '../pages/endpoints-page';
import { MaliciousHashesPage } from '../pages/malicious-hashes-page';

test.describe('malicious hash list', () => {
  const hash = randomHash();

  test.afterAll(async ({ request }) => {
    await removeMaliciousHash(request, hash);
  });

  test('a hash added in the UI is detected in later reports, and no longer once removed', async ({
    page,
    request,
  }) => {
    const hashes = new MaliciousHashesPage(page);
    const endpoints = new EndpointsPage(page);
    const device = new EndpointDevice();
    await device.connect();

    await hashes.goto();
    await hashes.add(hash, HASH_DESCRIPTIONS.E2E_DROPPER);
    await expect(page.getByText(CONTENT.HASH_ADDED_NOTICE)).toBeVisible();
    await expect(hashes.row(hash)).toContainText(HASH_DESCRIPTIONS.E2E_DROPPER);

    await reportScan(request, { endpointUuid: device.uuid, hashes: [hash] });
    expect(await device.next('terminate')).toMatchObject({ hashes: [hash] });

    await endpoints.openTab();
    await endpoints.eventually(() => expect(endpoints.threatsButton(device.uuid, 1)).toBeVisible());

    await hashes.goto();
    await hashes.remove(hash);
    await expect(hashes.row(hash)).toBeHidden();

    await reportScan(request, { endpointUuid: device.uuid, hashes: [hash] });
    await endpoints.openTab();
    await endpoints.eventually(() => expect(endpoints.threatsButton(device.uuid, 0)).toBeVisible());
    await device.disconnect();
  });

  test('a malformed hash is refused in the form', async ({ page }) => {
    const hashes = new MaliciousHashesPage(page);
    await hashes.goto();

    await hashes.submitHash('not-a-hash');

    await expect(hashes.hashField).toHaveAttribute('aria-invalid', 'true');
    await expect(hashes.dialog).toBeVisible();
  });
});
