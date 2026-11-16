import type { Options } from 'k6/options';
import { PROFILE } from '../config/profiles.ts';
import {
  COMMON_THRESHOLDS,
  DASHBOARD_THRESHOLDS,
  HASH_LIST_THRESHOLDS,
  INGESTION_THRESHOLDS,
  PIPELINE_THRESHOLDS,
} from '../config/thresholds.ts';
import { requireReadyStack } from '../helpers/api-client.ts';
import { type FleetData, newEndpointFleet } from '../helpers/test-data.ts';
import { seedFleet } from '../scenarios/scan-ingestion.ts';

/**
 * Everything at once, as in production: the fleet reports, people watch the dashboard, analysts
 * change the list, and probes time the scan chain under that combined load.
 */
export const options: Options = {
  scenarios: {
    scanIngestion: { ...PROFILE.scanIngestion, exec: 'scanIngestion' },
    pipelineLatency: { ...PROFILE.pipelineLatency, exec: 'pipelineLatency' },
    dashboardReads: { ...PROFILE.dashboardReads, exec: 'dashboardReads' },
    hashListChanges: { ...PROFILE.hashListChanges, exec: 'hashListChanges' },
  },
  thresholds: {
    ...COMMON_THRESHOLDS,
    ...INGESTION_THRESHOLDS,
    ...PIPELINE_THRESHOLDS,
    ...DASHBOARD_THRESHOLDS,
    ...HASH_LIST_THRESHOLDS,
  },
  setupTimeout: '5m',
};

/** Seeds the fleet, so the dashboard reads a full list from the first second. */
export function setup(): FleetData {
  requireReadyStack();
  const fleet = newEndpointFleet(PROFILE.endpointCount);
  seedFleet(fleet);
  return fleet;
}

export { dashboardReads } from '../scenarios/dashboard-reads.ts';
export { hashListChanges } from '../scenarios/hash-list-changes.ts';
export { pipelineLatency } from '../scenarios/pipeline-latency.ts';
export { scanIngestion } from '../scenarios/scan-ingestion.ts';
