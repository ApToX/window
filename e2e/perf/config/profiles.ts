import { devices } from '@playwright/test';

/** How a perf run is shaped: the device it emulates, how slow its CPU is, how long it watches. */
export const PERF_PROFILE = {
  /** Desktop Chrome: viewport, user agent and device scale factor. */
  DEVICE: devices['Desktop Chrome'],
  /** CPU slowdown factor; `PERF_CPU_THROTTLE=4` emulates a CPU four times slower. */
  CPU_THROTTLE_RATE: Number(process.env.PERF_CPU_THROTTLE ?? 1),
  /**
   * Long enough for three of the UI's 10 s refreshes; `PERF_POLLING_MS=95000` also covers three
   * of its 30 s clock ticks.
   */
  POLLING_MS: Number(process.env.PERF_POLLING_MS ?? 30_000),
  /** Threats seeded for the threats dialog run; `PERF_THREATS` overrides it. */
  THREATS_TO_SEED: Number(process.env.PERF_THREATS ?? 1000),
};
