import type { Options } from 'k6/options';
import { PROFILE } from '../config/profiles.ts';
import { COMMON_THRESHOLDS, DASHBOARD_THRESHOLDS } from '../config/thresholds.ts';
import { requireReadyStack } from '../helpers/api-client.ts';
import { newEndpointFleet } from '../helpers/test-data.ts';
import { seedFleet } from '../scenarios/scan-ingestion.ts';

/** People browsing the Endpoints page and its threats dialog. */
export const options: Options = {
  scenarios: {
    dashboardReads: { ...PROFILE.dashboardReads, exec: 'dashboardReads' },
  },
  thresholds: { ...COMMON_THRESHOLDS, ...DASHBOARD_THRESHOLDS },
  // Seeding sends one report per endpoint before the run starts.
  setupTimeout: '5m',
};

/** Fills the list first: one report from every endpoint of the profile's fleet. */
export function setup(): void {
  requireReadyStack();
  seedFleet(newEndpointFleet(PROFILE.endpointCount));
}

export { dashboardReads } from '../scenarios/dashboard-reads.ts';
