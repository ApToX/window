import { randomUUID } from 'node:crypto';
import { expect, type Page, type Response, test } from '@playwright/test';
import type { SortDirection } from '@window/contracts';
import { inMinutes, inSeconds, reportScan } from '../support/api';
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
    await expect(endpoints.nextExpectedOf(device.uuid)).toHaveText('—');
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
    await device.connect(inMinutes(-1));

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
    await reportScan(request, { endpointUuid: uuid, nextExpectedAt: inSeconds(4) });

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
    const threatsHeader = page.getByRole('columnheader', { name: 'Threats' });
    const threatsSortButton = page.getByRole('button', { name: 'Threats', exact: true });

    // The header state alone would pass with client-side sorting; the request shows the UI asks the
    // server to sort (the server's own sorting is covered by state-manager's integration tests).
    const ascendingRequest = waitForThreatsSortRequest(page, 'asc');
    await threatsSortButton.click();
    await ascendingRequest;
    await expect(threatsHeader).toHaveAttribute('aria-sort', 'ascending');

    const descendingRequest = waitForThreatsSortRequest(page, 'desc');
    await threatsSortButton.click();
    await descendingRequest;
    await expect(threatsHeader).toHaveAttribute('aria-sort', 'descending');
  });
});

/** Resolves on the endpoint list request that sorts by threat count in `direction`. */
function waitForThreatsSortRequest(page: Page, direction: SortDirection): Promise<Response> {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === '/api/endpoints' &&
      url.searchParams.get('sortBy') === 'threatsCount' &&
      url.searchParams.get('sortDir') === direction &&
      response.ok()
    );
  });
}
