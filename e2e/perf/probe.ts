import type { CDPSession, Page } from '@playwright/test';

/** What one measured phase cost the client. Times in ms, sizes in KB/MB. */
export interface PhaseReport {
  phase: string;
  wallMs: number;
  /** Main-thread busy time (Chrome's TaskDuration) and its share of the wall time. */
  cpu: { busyMs: number; busyPct: number; scriptMs: number; styleMs: number; layoutMs: number };
  /** Tasks over 50 ms: the page could not respond to input while they ran. */
  longTasks: { count: number; totalMs: number; maxMs: number };
  /** Time between animation frames; a 60 Hz page draws one every ~16.7 ms. */
  frames: { count: number; fps: number; p95Ms: number; maxMs: number; over50Ms: number };
  memory: { heapMB: number; heapAfterGcMB: number; domNodes: number; listeners: number };
  network: {
    requests: number;
    failed: number;
    transferKB: number;
    slowest?: { url: string; ms: number };
  };
}

/** Navigation and paint timings of the last page load. */
export interface LoadReport {
  ttfbMs: number;
  domContentLoadedMs: number;
  loadMs: number;
  fcpMs: number | null;
  lcpMs: number | null;
  /** Cumulative layout shift; under 0.1 is "good" by Web Vitals. */
  cls: number;
  resources: number;
  transferKB: number;
}

/** Collected inside the page by `installCollectors`, read back as `window.__perf`. */
interface PageStats {
  longTasks: number[];
  frames: number[];
  lcp: number | null;
  cls: number;
}

/** Chrome's performance counters by name, e.g. `TaskDuration` (seconds) or `Nodes`. */
type Metrics = Record<string, number>;

/** One network request seen through the DevTools protocol. Timestamps in seconds. */
interface TrackedRequest {
  url: string;
  start: number;
  /** Unset while the request is still in flight. */
  end?: number;
  failed?: boolean;
  bytes?: number;
}

/**
 * Runs in the page before any of its scripts. Serialized into the page, so it must not use
 * anything from this module.
 */
function installCollectors(): void {
  const stats = { longTasks: [], frames: [], lcp: null, cls: 0 } as PageStats;
  (window as unknown as { __perf: PageStats }).__perf = stats;

  const observe = (type: string, onEntry: (entry: PerformanceEntry) => void): void => {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        onEntry(entry);
      }
    });
    observer.observe({ type, buffered: true });
  };

  observe('longtask', (entry) => {
    stats.longTasks.push(entry.duration);
  });
  observe('largest-contentful-paint', (entry) => {
    stats.lcp = entry.startTime;
  });
  observe('layout-shift', (entry) => {
    const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean };
    // Shifts right after user input are expected and do not count toward CLS.
    if (!shift.hadRecentInput) {
      stats.cls += shift.value;
    }
  });

  let lastFrameAt = performance.now();
  const recordFrame = (now: number): void => {
    stats.frames.push(now - lastFrameAt);
    lastFrameAt = now;
    requestAnimationFrame(recordFrame);
  };
  requestAnimationFrame(recordFrame);
}

/**
 * Measures what the client spends (CPU, frames, memory, network) while a page does something.
 * Attach before the first navigation, then wrap each step in `measure`:
 *
 *   const probe = await PerfProbe.attach(page);
 *   await probe.measure('open dialog', () => button.click(), 500);
 *
 * Chromium only (uses the DevTools protocol). Set PERF_CPU_THROTTLE=4 to emulate a slower CPU.
 */
export class PerfProbe {
  readonly reports: PhaseReport[] = [];
  private readonly requests = new Map<string, TrackedRequest>();

  private constructor(
    readonly page: Page,
    private readonly cdp: CDPSession,
  ) {}

  static async attach(page: Page): Promise<PerfProbe> {
    const cdp = await page.context().newCDPSession(page);
    const probe = new PerfProbe(page, cdp);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');

    const cpuThrottle = Number(process.env.PERF_CPU_THROTTLE ?? 1);
    if (cpuThrottle > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuThrottle });
    }

    cdp.on('Network.requestWillBeSent', (event) => {
      probe.requests.set(event.requestId, { url: event.request.url, start: event.timestamp });
    });
    cdp.on('Network.loadingFinished', (event) => {
      const request = probe.requests.get(event.requestId);
      if (request) {
        request.bytes = event.encodedDataLength;
        request.end = event.timestamp;
      }
    });
    cdp.on('Network.loadingFailed', (event) => {
      const request = probe.requests.get(event.requestId);
      if (request) {
        request.failed = true;
        request.end = event.timestamp;
      }
    });

    await page.addInitScript(installCollectors);
    return probe;
  }

  /** Runs `action`, waits `settleMs` more (to catch the work it triggers), and reports the cost. */
  async measure(
    phase: string,
    action: () => Promise<unknown> = async () => {},
    settleMs = 0,
  ): Promise<PhaseReport> {
    await this.resetPageStats();
    this.requests.clear();
    const metricsBefore = await this.metrics();
    const startedAt = Date.now();

    await action();
    if (settleMs > 0) {
      await this.page.waitForTimeout(settleMs);
    }

    const wallMs = Date.now() - startedAt;
    const metricsAfter = await this.metrics();
    const pageStats = await this.readPageStats();
    await this.cdp.send('HeapProfiler.collectGarbage');
    const metricsAfterGc = await this.metrics();

    const report: PhaseReport = {
      phase,
      wallMs,
      cpu: cpuReport(metricsBefore, metricsAfter, wallMs),
      longTasks: longTasksReport(pageStats.longTasks),
      frames: framesReport(pageStats.frames),
      memory: memoryReport(metricsAfter, metricsAfterGc),
      network: networkReport([...this.requests.values()]),
    };
    this.reports.push(report);
    return report;
  }

  /** Navigation and paint timings of the current document (call after it loaded). */
  async loadTimings(): Promise<LoadReport> {
    // Paint entries can land after `load` and `networkidle`; null if none came within 5 s.
    await this.page
      .waitForFunction(
        () => (window as unknown as { __perf: PageStats }).__perf.lcp !== null,
        undefined,
        { timeout: 5_000 },
      )
      .catch(() => {});

    // Runs in the page, so it cannot call this module's helpers.
    return this.page.evaluate(() => {
      const [navigation] = performance.getEntriesByType(
        'navigation',
      ) as PerformanceNavigationTiming[];
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const firstContentfulPaint = performance.getEntriesByName('first-contentful-paint')[0];
      const stats = (window as unknown as { __perf: PageStats }).__perf;

      let transferBytes = navigation.transferSize;
      for (const resource of resources) {
        transferBytes += resource.transferSize;
      }

      return {
        ttfbMs: Math.round(navigation.responseStart),
        domContentLoadedMs: Math.round(navigation.domContentLoadedEventEnd),
        loadMs: Math.round(navigation.loadEventEnd),
        fcpMs: firstContentfulPaint ? Math.round(firstContentfulPaint.startTime) : null,
        lcpMs: stats.lcp === null ? null : Math.round(stats.lcp),
        cls: Number(stats.cls.toFixed(3)),
        resources: resources.length,
        transferKB: Math.round(transferBytes / 1024),
      };
    });
  }

  /** One row per phase, for console.table. */
  table(): Record<string, string | number>[] {
    return this.reports.map(({ phase, wallMs, cpu, longTasks, frames, memory, network }) => ({
      phase,
      'wall ms': wallMs,
      'cpu %': cpu.busyPct,
      'cpu ms': cpu.busyMs,
      'script ms': cpu.scriptMs,
      'long tasks': longTasks.count,
      'max task ms': longTasks.maxMs,
      fps: frames.fps,
      'p95 frame ms': frames.p95Ms,
      'max frame ms': frames.maxMs,
      'heap MB (gc)': memory.heapAfterGcMB,
      'DOM nodes': memory.domNodes,
      requests: network.requests,
      'KB in': network.transferKB,
      'slowest ms': network.slowest?.ms ?? 0,
    }));
  }

  /** Starts the next phase's long tasks and frames from empty. */
  private async resetPageStats(): Promise<void> {
    await this.page.evaluate(() => {
      const stats = (window as unknown as { __perf?: PageStats }).__perf;
      if (stats) {
        stats.longTasks.length = 0;
        stats.frames.length = 0;
      }
    });
  }

  private readPageStats(): Promise<PageStats> {
    return this.page.evaluate(() => (window as unknown as { __perf: PageStats }).__perf);
  }

  private async metrics(): Promise<Metrics> {
    const response = await this.cdp.send('Performance.getMetrics');
    const metricsByName: Metrics = {};
    for (const metric of response.metrics) {
      metricsByName[metric.name] = metric.value;
    }
    return metricsByName;
  }
}

function cpuReport(before: Metrics, after: Metrics, wallMs: number): PhaseReport['cpu'] {
  // Chrome reports these durations in seconds, accumulated since the page opened.
  const spentMs = (metricName: string): number => (after[metricName] - before[metricName]) * 1000;
  const busyMs = spentMs('TaskDuration');
  return {
    busyMs: round(busyMs),
    busyPct: round((busyMs / wallMs) * 100, 1),
    scriptMs: round(spentMs('ScriptDuration')),
    styleMs: round(spentMs('RecalcStyleDuration')),
    layoutMs: round(spentMs('LayoutDuration')),
  };
}

function longTasksReport(taskDurations: number[]): PhaseReport['longTasks'] {
  return {
    count: taskDurations.length,
    totalMs: round(sum(taskDurations)),
    maxMs: round(Math.max(0, ...taskDurations)),
  };
}

function framesReport(frameTimes: number[]): PhaseReport['frames'] {
  const totalFrameMs = sum(frameTimes);
  let fps = 0;
  if (totalFrameMs > 0) {
    fps = round((frameTimes.length / totalFrameMs) * 1000, 1);
  }

  let framesOver50Ms = 0;
  for (const frameTime of frameTimes) {
    if (frameTime > 50) {
      framesOver50Ms++;
    }
  }

  return {
    count: frameTimes.length,
    fps,
    p95Ms: round(percentile(frameTimes, 95), 1),
    maxMs: round(Math.max(0, ...frameTimes)),
    over50Ms: framesOver50Ms,
  };
}

function memoryReport(afterAction: Metrics, afterGc: Metrics): PhaseReport['memory'] {
  const bytesPerMB = 2 ** 20;
  return {
    heapMB: round(afterAction.JSHeapUsedSize / bytesPerMB, 1),
    heapAfterGcMB: round(afterGc.JSHeapUsedSize / bytesPerMB, 1),
    domNodes: afterGc.Nodes,
    listeners: afterGc.JSEventListeners,
  };
}

function networkReport(requests: TrackedRequest[]): PhaseReport['network'] {
  let failed = 0;
  let transferBytes = 0;
  let slowest: { url: string; ms: number } | undefined;

  for (const request of requests) {
    // Still in flight when the phase ended: neither its size nor its duration is known.
    if (request.end === undefined) {
      continue;
    }
    transferBytes += request.bytes ?? 0;
    if (request.failed) {
      failed++;
      continue;
    }
    const durationMs = round((request.end - request.start) * 1000);
    if (!slowest || durationMs > slowest.ms) {
      slowest = { url: request.url, ms: durationMs };
    }
  }

  return { requests: requests.length, failed, transferKB: round(transferBytes / 1024), slowest };
}

function sum(values: number[]): number {
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total;
}

function round(value: number, digits = 0): number {
  return Number(value.toFixed(digits));
}

/** The value below which `p` percent of `values` fall (nearest rank); 0 for no values. */
function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, rank)];
}
