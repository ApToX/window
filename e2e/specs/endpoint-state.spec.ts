import { randomUUID } from 'node:crypto';
import { expect, type Page, type Response, test } from '@playwright/test';
import { CommunicationType, type SortDirection } from '@window/contracts';
import { reportScan } from '../helpers/api-client';
import { EndpointDevice } from '../helpers/endpoint-device';
import { inMinutes, inSeconds } from '../helpers/time';
import { ENDPOINTS_PAGE_CONTENT as CONTENT } from '../object-repository/application-content/endpoints-page-content';
import { EndpointsPage } from '../pages/endpoints-page';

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
      expect(endpoints.stateOf(device.uuid)).toContainText(CONTENT.STATE_ACTIVE),
    );
    await expect(endpoints.connectedIcon(device.uuid)).toBeVisible();
    await expect(endpoints.nextExpectedOf(device.uuid)).toHaveText(CONTENT.NO_NEXT_EXPECTED_TIME);
    await expect(endpoints.row(device.uuid)).toContainText(CommunicationType.Tcp);

    await device.disconnect();

    await endpoints.eventually(() =>
      expect(endpoints.stateOf(device.uuid)).toContainText(CONTENT.STATE_UNSTABLE),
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
      expect(endpoints.stateOf(device.uuid)).toContainText(CONTENT.STATE_ACTIVE),
    );
    await expect(endpoints.connectedIcon(device.uuid)).toBeVisible();

    await device.disconnect();
  });

  test('an endpoint reporting only over REST turns unstable when it misses its next time', async ({
    page,
    request,
  }) => {
    // Long enough for a slow (dev-mode) page load to still see the endpoint Active first.
    test.setTimeout(90_000);
    const endpoints = new EndpointsPage(page);
    const endpointUuid = randomUUID();
    await reportScan(request, { endpointUuid, nextExpectedAt: inSeconds(20) });

    await endpoints.goto();
    await endpoints.eventually(() =>
      expect(endpoints.stateOf(endpointUuid)).toContainText(CONTENT.STATE_ACTIVE),
    );
    await expect(endpoints.row(endpointUuid)).toContainText(CommunicationType.Rest);

    // Up to 20 s until the next expected time passes, plus refresh time.
    await endpoints.eventually(
      () => expect(endpoints.stateOf(endpointUuid)).toContainText(CONTENT.STATE_UNSTABLE),
      45_000,
    );
  });

  test('the table sorts on the server when a column header is clicked', async ({
    page,
    request,
  }) => {
    const endpoints = new EndpointsPage(page);
    await reportScan(request, { endpointUuid: randomUUID() });
    await endpoints.goto();

    // The header state alone would pass with client-side sorting; the request shows the UI asks the
    // server to sort (the server's own sorting is covered by state-manager's integration tests).
    const ascendingRequest = waitForThreatsSortRequest(page, 'asc');
    await endpoints.sortByThreats();
    await ascendingRequest;
    await expect(endpoints.threatsColumnHeader).toHaveAttribute('aria-sort', 'ascending');

    const descendingRequest = waitForThreatsSortRequest(page, 'desc');
    await endpoints.sortByThreats();
    await descendingRequest;
    await expect(endpoints.threatsColumnHeader).toHaveAttribute('aria-sort', 'descending');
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
