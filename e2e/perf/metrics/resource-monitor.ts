import type { CDPSession, Page } from '@playwright/test';
import { PERF_PROFILE } from '../config/profiles';

/** Chrome's performance counters by name, e.g. `TaskDuration` (seconds) or `Nodes`. */
export type Metrics = Record<string, number>;

/** One network request seen through the DevTools protocol. Timestamps in seconds. */
export interface TrackedRequest {
  url: string;
  start: number;
  /** Unset while the request is still in flight. */
  end?: number;
  failed?: boolean;
  bytes?: number;
}

/**
 * What the browser spends outside the page's own view: CPU time, heap, DOM nodes and network,
 * read through the DevTools protocol. Chromium only.
 */
export class ResourceMonitor {
  private readonly requests = new Map<string, TrackedRequest>();

  private constructor(private readonly cdp: CDPSession) {}

  /** Starts monitoring the page, throttling its CPU when the profile asks for it. */
  static async attach(page: Page): Promise<ResourceMonitor> {
    const cdp = await page.context().newCDPSession(page);
    const monitor = new ResourceMonitor(cdp);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');

    if (PERF_PROFILE.CPU_THROTTLE_RATE > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: PERF_PROFILE.CPU_THROTTLE_RATE });
    }

    cdp.on('Network.requestWillBeSent', (event) => {
      monitor.requests.set(event.requestId, { url: event.request.url, start: event.timestamp });
    });
    cdp.on('Network.loadingFinished', (event) => {
      const request = monitor.requests.get(event.requestId);
      if (request) {
        request.bytes = event.encodedDataLength;
        request.end = event.timestamp;
      }
    });
    cdp.on('Network.loadingFailed', (event) => {
      const request = monitor.requests.get(event.requestId);
      if (request) {
        request.failed = true;
        request.end = event.timestamp;
      }
    });

    return monitor;
  }

  /** Forgets earlier requests, so the next phase counts only its own. */
  clearRequests(): void {
    this.requests.clear();
  }

  trackedRequests(): TrackedRequest[] {
    return [...this.requests.values()];
  }

  async metrics(): Promise<Metrics> {
    const response = await this.cdp.send('Performance.getMetrics');
    const metricsByName: Metrics = {};
    for (const metric of response.metrics) {
      metricsByName[metric.name] = metric.value;
    }
    return metricsByName;
  }

  async collectGarbage(): Promise<void> {
    await this.cdp.send('HeapProfiler.collectGarbage');
  }
}
