import { reportScan } from '../helpers/api-client.ts';
import { buildScanReport, type FleetData, pickRandom } from '../helpers/test-data.ts';

/** Share of reports that contain a known-malicious file, so the whole chain runs for some. */
const MALICIOUS_REPORT_SHARE = 0.05;

/** One report from every endpoint, so the dashboard has a full list to read; for `setup()`. */
export function seedFleet(fleet: FleetData): void {
  for (const endpointUuid of fleet.endpointUuids) {
    const isMalicious = Math.random() < MALICIOUS_REPORT_SHARE;
    reportScan(buildScanReport(endpointUuid, isMalicious));
  }
}

/**
 * The endpoint fleet reporting scans over REST. One iteration is one report from a random
 * endpoint; the profile sets how many arrive per second, whatever the response times.
 */
export function scanIngestion(fleet: FleetData): void {
  const endpointUuid = pickRandom(fleet.endpointUuids);
  const isMalicious = Math.random() < MALICIOUS_REPORT_SHARE;
  reportScan(buildScanReport(endpointUuid, isMalicious));
}
