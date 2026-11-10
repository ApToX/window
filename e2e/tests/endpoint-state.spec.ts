import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { reportScan } from '../support/api';
import { EndpointDevice } from '../support/endpoint-device';
import { EndpointsPage } from '../support/pages';

test.describe('endpoint state', () => {
  test('an endpoint first seen over TCP is registered, active while connected, unstable after', async ({
    page,
  }) => {
    const endpoints = new EndpointsPage(page);
    const device = new EndpointDevice();
    // No next expected time in hello: it has not said when it will report.
    await device.connect();

    await endpoints.goto();
    await endpoints.eventually(() =>
      expect(endpoints.stateOf(device.uuid)).toContainText('Active'),
    );
    await expect(endpoints.connectedIcon(device.uuid)).toBeVisible();
    await expect(endpoints.row(device.uuid).getByRole('cell').nth(3)).toHaveText('—');
    await expect(endpoints.row(device.uuid)).toContainText('TCP');

    await device.disconnect();

    await endpoints.eventually(() =>
      expect(endpoints.stateOf(device.uuid)).toContainText('Unstable'),
    );
    await expect(endpoints.connectedIcon(device.uuid)).toBeHidden();
  });

  test('a connected endpoint stays active after its next expected time passes', async ({
    page,
  }) => {
    const endpoints = new EndpointsPage(page);
    const device = new EndpointDevice();
    await device.connect(new Date(Date.now() + 2_000).toISOString());

    await endpoints.goto();
    await page.waitForTimeout(3_000);
    await endpoints.eventually(() =>
      expect(endpoints.stateOf(device.uuid)).toContainText('Active'),
    );
    await expect(endpoints.connectedIcon(device.uuid)).toBeVisible();

    await device.disconnect();
  });

  test('an endpoint reporting only over REST turns unstable when it misses its next time', async ({
    page,
    request,
  }) => {
    const endpoints = new EndpointsPage(page);
    const uuid = randomUUID();
    await reportScan(request, {
      endpointUuid: uuid,
      nextExpectedAt: new Date(Date.now() + 4_000).toISOString(),
    });

    await endpoints.goto();
    await endpoints.eventually(() => expect(endpoints.stateOf(uuid)).toContainText('Active'));
    await expect(endpoints.row(uuid)).toContainText('REST');

    await endpoints.eventually(() => expect(endpoints.stateOf(uuid)).toContainText('Unstable'));
  });

  test('the table sorts on the server when a column header is clicked', async ({
    page,
    request,
  }) => {
    const endpoints = new EndpointsPage(page);
    await reportScan(request, { endpointUuid: randomUUID() });
    await endpoints.goto();

    await page.getByRole('button', { name: 'Threats', exact: true }).click();
    await expect(page.getByRole('columnheader', { name: 'Threats' })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    await page.getByRole('button', { name: 'Threats', exact: true }).click();
    await expect(page.getByRole('columnheader', { name: 'Threats' })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  });
});
