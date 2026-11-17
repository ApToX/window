import { requestScan } from '../helpers/api-client.ts';
import { type FleetData, pickRandom } from '../helpers/test-data.ts';

/**
 * An analyst clicking "Scan now" on an endpoint. The fleet never connects over TCP, so the first
 * request for an endpoint stores a command and publishes `scan.requested` through tcp-commander's
 * outbox; later ones for the same endpoint get the command already waiting.
 */
export function scanRequests(fleet: FleetData): void {
  requestScan(pickRandom(fleet.endpointUuids));
}
