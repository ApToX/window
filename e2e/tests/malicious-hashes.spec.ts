import { expect, test } from '@playwright/test';
import { randomHash, removeMaliciousHash, reportScan } from '../support/api';
import { EndpointDevice } from '../support/endpoint-device';
import { EndpointsPage, MaliciousHashesPage } from '../support/pages';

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
    await hashes.add(hash, 'E2E dropper');
    await expect(page.getByText(/^Hash added/)).toBeVisible();
    await expect(hashes.row(hash)).toContainText('E2E dropper');

    await reportScan(request, { endpointUuid: device.uuid, hashes: [hash] });
    expect(await device.next('terminate')).toMatchObject({ hashes: [hash] });

    await page.getByRole('tab', { name: 'Endpoints' }).click();
    await endpoints.eventually(() =>
      expect(
        endpoints.row(device.uuid).getByRole('button', { name: 'Show 1 threats' }),
      ).toBeVisible(),
    );

    await hashes.goto();
    await hashes.remove(hash);
    await expect(hashes.row(hash)).toBeHidden();

    await reportScan(request, { endpointUuid: device.uuid, hashes: [hash] });
    await page.getByRole('tab', { name: 'Endpoints' }).click();
    await endpoints.eventually(() =>
      expect(
        endpoints.row(device.uuid).getByRole('button', { name: 'Show threats' }),
      ).toBeVisible(),
    );
    await device.disconnect();
  });

  test('a malformed hash is refused in the form', async ({ page }) => {
    const hashes = new MaliciousHashesPage(page);
    await hashes.goto();

    await page.getByRole('button', { name: 'Add hash' }).click();
    const dialog = page.getByRole('dialog');
    const field = dialog.getByRole('textbox', { name: /^Hash/ });
    await field.fill('not-a-hash');
    await dialog.getByRole('button', { name: 'Add hash' }).click();

    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog).toBeVisible();
  });
});
