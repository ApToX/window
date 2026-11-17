import type { Options } from 'k6/options';
import { PROFILE } from '../config/profiles.ts';
import {
  COMMON_THRESHOLDS,
  INGESTION_THRESHOLDS,
  PIPELINE_THRESHOLDS,
} from '../config/thresholds.ts';
import { requireReadyStack } from '../helpers/api-client.ts';
import { type FleetData, newEndpointFleet } from '../helpers/test-data.ts';
import { PROBE_GRACEFUL_STOP } from '../scenarios/pipeline-latency.ts';

/** The fleet reports scans while probes time how long the services take to process them. */
export const options: Options = {
  scenarios: {
    scanIngestion: { ...PROFILE.scanIngestion, exec: 'scanIngestion' },
    pipelineLatency: {
      ...PROFILE.pipelineLatency,
      exec: 'pipelineLatency',
      gracefulStop: PROBE_GRACEFUL_STOP,
    },
  },
  thresholds: { ...COMMON_THRESHOLDS, ...INGESTION_THRESHOLDS, ...PIPELINE_THRESHOLDS },
};

export function setup(): FleetData {
  requireReadyStack();
  return newEndpointFleet(PROFILE.endpointCount);
}

export { pipelineLatency } from '../scenarios/pipeline-latency.ts';
export { scanIngestion } from '../scenarios/scan-ingestion.ts';
