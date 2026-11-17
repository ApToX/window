import { sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { pollThreatsTotal, reportScan } from '../helpers/api-client.ts';
import { buildScanReport } from '../helpers/test-data.ts';

/** From sending a malicious report to its threat being readable over the API. */
const scanToThreat = new Trend('scan_to_threat_ms', true);
/** Malicious reports whose threat never showed up within `TIMEOUT_MS`. */
const pipelineTimeouts = new Counter('pipeline_timeouts');

const TIMEOUT_MS = 30_000;
const POLL_INTERVAL_SECONDS = 0.25;

/**
 * The probe scenario's `gracefulStop`: longer than one probe's wait, so a probe still waiting when
 * the scenario ends is counted as a sample or a timeout instead of being cut off.
 */
export const PROBE_GRACEFUL_STOP = `${TIMEOUT_MS / 1000 + 10}s`;

/**
 * Times the whole scan chain while the other scenarios load it: a new endpoint reports a scan with
 * EICAR, then the probe polls until state-manager shows the threat. api-gateway answers 202 as soon
 * as RabbitMQ has the report, so only this shows how far behind the services are.
 */
export function pipelineLatency(): void {
  const endpointUuid = crypto.randomUUID();
  const reportedAt = Date.now();
  if (!reportScan(buildScanReport(endpointUuid, true))) {
    return;
  }

  while (Date.now() - reportedAt < TIMEOUT_MS) {
    const threatsTotal = pollThreatsTotal(endpointUuid);
    if (threatsTotal !== undefined && threatsTotal >= 1) {
      scanToThreat.add(Date.now() - reportedAt);
      return;
    }
    sleep(POLL_INTERVAL_SECONDS);
  }
  pipelineTimeouts.add(1);
}
