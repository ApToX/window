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
    // Already overdue when it connects, so no waiting is needed: only the connection keeps it active.
    await device.connect(new Date(Date.now() - 60_000).toISOString());

    await endpoints.goto();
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

    const sorted = (dir: 'asc' | 'desc') =>
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === '/api/endpoints' &&
          url.searchParams.get('sortBy') === 'threatsCount' &&
          url.searchParams.get('sortDir') === dir &&
          response.ok()
        );
      });

    // The header state alone would pass with client-side sorting; the request shows the UI asks the
    // server to sort (the server's own sorting is covered by state-manager's integration tests).
    const ascending = sorted('asc');
    await page.getByRole('button', { name: 'Threats', exact: true }).click();
    await ascending;
    await expect(page.getByRole('columnheader', { name: 'Threats' })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    const descending = sorted('desc');
    await page.getByRole('button', { name: 'Threats', exact: true }).click();
    await descending;
    await expect(page.getByRole('columnheader', { name: 'Threats' })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  });
});
