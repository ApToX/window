import { reportScan } from '../helpers/api-client.ts';
import { buildScanReport, type FleetData, pickRandom } from '../helpers/test-data.ts';

/** Share of reports that contain a known-malicious file, so the whole chain runs for some. */
const MALICIOUS_REPORT_SHARE = 0.05;

/**
 * One report from every endpoint, so the dashboard has a full list to read; for `setup()`. The last
 * report is always malicious: it is the newest, so the dashboard's first page has threats to open.
 */
export function seedFleet(fleet: FleetData): void {
  const lastIndex = fleet.endpointUuids.length - 1;
  fleet.endpointUuids.forEach((endpointUuid, index) => {
    const isMalicious = index === lastIndex || isMaliciousReport();
    reportScan(buildScanReport(endpointUuid, isMalicious));
  });
}

/**
 * The endpoint fleet reporting scans over REST. One iteration is one report from a random
 * endpoint; the profile sets how many arrive per second, whatever the response times.
 */
export function scanIngestion(fleet: FleetData): void {
  const endpointUuid = pickRandom(fleet.endpointUuids);
  reportScan(buildScanReport(endpointUuid, isMaliciousReport()));
}

function isMaliciousReport(): boolean {
  return Math.random() < MALICIOUS_REPORT_SHARE;
}
