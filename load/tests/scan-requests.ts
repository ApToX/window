import type { Options } from 'k6/options';
import { PROFILE } from '../config/profiles.ts';
import { COMMON_THRESHOLDS, SCAN_REQUEST_THRESHOLDS } from '../config/thresholds.ts';
import { requireReadyStack } from '../helpers/api-client.ts';
import { type FleetData, newEndpointFleet } from '../helpers/test-data.ts';

/** Analysts asking endpoints to scan now; each new command goes through tcp-commander's outbox. */
export const options: Options = {
  scenarios: {
    scanRequests: { ...PROFILE.scanRequests, exec: 'scanRequests' },
  },
  thresholds: { ...COMMON_THRESHOLDS, ...SCAN_REQUEST_THRESHOLDS },
};

export function setup(): FleetData {
  requireReadyStack();
  return newEndpointFleet(PROFILE.endpointCount);
}

export { scanRequests } from '../scenarios/scan-requests.ts';
