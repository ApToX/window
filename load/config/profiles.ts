import type { Scenario } from 'k6/options';

/** How hard a run pushes, picked with `PROFILE` (default `smoke`). */
type ProfileName = 'smoke' | 'load' | 'stress' | 'soak';

interface Profile {
  /** Endpoint devices that report again and again, as a real fleet does. */
  endpointCount: number;
  /** Scan reports per second from the fleet. */
  scanIngestion: Scenario;
  /** A few probes that time one malicious report until its threat is visible. */
  pipelineLatency: Scenario;
  /** People watching the dashboard. */
  dashboardReads: Scenario;
  /** Changes to the malicious list; each one reloads the list on every hash-analyzer instance. */
  hashListChanges: Scenario;
  /** On-demand scans asked from the dashboard; each new one goes through tcp-commander's outbox. */
  scanRequests: Scenario;
}

const PROFILES: Record<ProfileName, Profile> = {
  /** A quick check that every scenario works against the stack: about 30 s, very light. */
  smoke: {
    endpointCount: 20,
    scanIngestion: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1s',
      duration: '30s',
      preAllocatedVUs: 5,
      maxVUs: 20,
    },
    pipelineLatency: { executor: 'constant-vus', vus: 1, duration: '30s' },
    dashboardReads: { executor: 'constant-vus', vus: 2, duration: '30s' },
    hashListChanges: {
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '5s',
      duration: '30s',
      preAllocatedVUs: 1,
      maxVUs: 2,
    },
    scanRequests: {
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '5s',
      duration: '30s',
      preAllocatedVUs: 1,
      maxVUs: 2,
    },
  },
  /** The expected busy hour: 5 minutes at a steady rate. */
  load: {
    endpointCount: 1_000,
    scanIngestion: {
      executor: 'constant-arrival-rate',
      rate: 50,
      timeUnit: '1s',
      duration: '5m',
      preAllocatedVUs: 20,
      maxVUs: 200,
    },
    pipelineLatency: { executor: 'constant-vus', vus: 2, duration: '5m' },
    dashboardReads: { executor: 'constant-vus', vus: 20, duration: '5m' },
    hashListChanges: {
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '5s',
      duration: '5m',
      preAllocatedVUs: 1,
      maxVUs: 5,
    },
    scanRequests: {
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '1s',
      duration: '5m',
      preAllocatedVUs: 2,
      maxVUs: 10,
    },
  },
  /** Ramps reports up until something gives, to find the ceiling: about 9 minutes. */
  stress: {
    endpointCount: 5_000,
    scanIngestion: {
      executor: 'ramping-arrival-rate',
      startRate: 10,
      timeUnit: '1s',
      stages: [
        { target: 100, duration: '2m' },
        { target: 300, duration: '3m' },
        { target: 600, duration: '3m' },
        { target: 0, duration: '1m' },
      ],
      preAllocatedVUs: 50,
      maxVUs: 1_000,
    },
    pipelineLatency: { executor: 'constant-vus', vus: 2, duration: '9m' },
    dashboardReads: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { target: 50, duration: '4m' },
        { target: 50, duration: '4m' },
        { target: 0, duration: '1m' },
      ],
    },
    hashListChanges: {
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '1s',
      duration: '9m',
      preAllocatedVUs: 2,
      maxVUs: 20,
    },
    scanRequests: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1s',
      duration: '9m',
      preAllocatedVUs: 5,
      maxVUs: 50,
    },
  },
  /** An hour at a moderate rate, to catch leaks and slow growth. */
  soak: {
    endpointCount: 1_000,
    scanIngestion: {
      executor: 'constant-arrival-rate',
      rate: 20,
      timeUnit: '1s',
      duration: '1h',
      preAllocatedVUs: 10,
      maxVUs: 100,
    },
    pipelineLatency: { executor: 'constant-vus', vus: 1, duration: '1h' },
    dashboardReads: { executor: 'constant-vus', vus: 10, duration: '1h' },
    hashListChanges: {
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '30s',
      duration: '1h',
      preAllocatedVUs: 1,
      maxVUs: 2,
    },
    scanRequests: {
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '10s',
      duration: '1h',
      preAllocatedVUs: 1,
      maxVUs: 2,
    },
  },
};

export const PROFILE = selectedProfile();

function selectedProfile(): Profile {
  const name = __ENV.PROFILE ?? 'smoke';
  if (!(name in PROFILES)) {
    throw new Error(`Unknown PROFILE "${name}"; use one of: ${Object.keys(PROFILES).join(', ')}`);
  }
  return PROFILES[name as ProfileName];
}
