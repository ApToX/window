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

interface PageStats {
  longTasks: number[];
  frames: number[];
  lcp: number | null;
  cls: number;
}

/** Runs in the page before any of its scripts. Must not use anything from this module. */
function installCollectors(): void {
  const stats = { longTasks: [], frames: [], lcp: null, cls: 0 } as PageStats;
  (window as unknown as { __perf: PageStats }).__perf = stats;
  const observe = (type: string, onEntry: (entry: PerformanceEntry) => void) =>
    new PerformanceObserver((list) => list.getEntries().forEach(onEntry)).observe({
      type,
      buffered: true,
    });
  observe('longtask', (entry) => stats.longTasks.push(entry.duration));
  observe('largest-contentful-paint', (entry) => (stats.lcp = entry.startTime));
  observe('layout-shift', (entry) => {
    const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean };
    if (!shift.hadRecentInput) stats.cls += shift.value;
  });
  let last = performance.now();
  const tick = (now: number) => {
    stats.frames.push(now - last);
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const round = (value: number, digits = 0) => Number(value.toFixed(digits));

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

interface Request {
  url: string;
  start: number;
  failed?: boolean;
  bytes?: number;
  end?: number;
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
  private requests = new Map<string, Request>();

  private constructor(
    readonly page: Page,
    private readonly cdp: CDPSession,
  ) {}

  static async attach(page: Page): Promise<PerfProbe> {
    const cdp = await page.context().newCDPSession(page);
    const probe = new PerfProbe(page, cdp);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    const throttle = Number(process.env.PERF_CPU_THROTTLE ?? 1);
    if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    cdp.on('Network.requestWillBeSent', (event) =>
      probe.requests.set(event.requestId, { url: event.request.url, start: event.timestamp }),
    );
    cdp.on('Network.loadingFinished', (event) => {
      const request = probe.requests.get(event.requestId);
      if (request) Object.assign(request, { bytes: event.encodedDataLength, end: event.timestamp });
    });
    cdp.on('Network.loadingFailed', (event) => {
      const request = probe.requests.get(event.requestId);
      if (request) Object.assign(request, { failed: true, end: event.timestamp });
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
    await this.page.evaluate(() => {
      const stats = (window as unknown as { __perf?: PageStats }).__perf;
      if (stats) stats.longTasks.length = stats.frames.length = 0;
    });
    this.requests.clear();
    const before = await this.metrics();
    const started = Date.now();

    await action();
    if (settleMs > 0) await this.page.waitForTimeout(settleMs);

    const wallMs = Date.now() - started;
    const after = await this.metrics();
    const stats = await this.page.evaluate(
      () => (window as unknown as { __perf: PageStats }).__perf,
    );
    await this.cdp.send('HeapProfiler.collectGarbage');
    const afterGc = await this.metrics();

    const spent = (name: string) => (after[name] - before[name]) * 1000;
    const done = [...this.requests.values()].filter((request) => request.end !== undefined);
    const slowest = done
      .filter((request) => !request.failed)
      .map((request) => ({ url: request.url, ms: round((request.end! - request.start) * 1000) }))
      .sort((a, b) => b.ms - a.ms)[0];
    const frameTime = stats.frames.reduce((sum, frame) => sum + frame, 0);

    const report: PhaseReport = {
      phase,
      wallMs,
      cpu: {
        busyMs: round(spent('TaskDuration')),
        busyPct: round((spent('TaskDuration') / wallMs) * 100, 1),
        scriptMs: round(spent('ScriptDuration')),
        styleMs: round(spent('RecalcStyleDuration')),
        layoutMs: round(spent('LayoutDuration')),
      },
      longTasks: {
        count: stats.longTasks.length,
        totalMs: round(stats.longTasks.reduce((sum, task) => sum + task, 0)),
        maxMs: round(Math.max(0, ...stats.longTasks)),
      },
      frames: {
        count: stats.frames.length,
        fps: frameTime > 0 ? round((stats.frames.length / frameTime) * 1000, 1) : 0,
        p95Ms: round(percentile(stats.frames, 95), 1),
        maxMs: round(Math.max(0, ...stats.frames)),
        over50Ms: stats.frames.filter((frame) => frame > 50).length,
      },
      memory: {
        heapMB: round(after.JSHeapUsedSize / 2 ** 20, 1),
        heapAfterGcMB: round(afterGc.JSHeapUsedSize / 2 ** 20, 1),
        domNodes: afterGc.Nodes,
        listeners: afterGc.JSEventListeners,
      },
      network: {
        requests: this.requests.size,
        failed: done.filter((request) => request.failed).length,
        transferKB: round(done.reduce((sum, request) => sum + (request.bytes ?? 0), 0) / 1024),
        slowest,
      },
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
    return this.page.evaluate(() => {
      const [nav] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const fcp = performance.getEntriesByName('first-contentful-paint')[0];
      const stats = (window as unknown as { __perf: PageStats }).__perf;
      return {
        ttfbMs: Math.round(nav.responseStart),
        domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
        loadMs: Math.round(nav.loadEventEnd),
        fcpMs: fcp ? Math.round(fcp.startTime) : null,
        lcpMs: stats.lcp === null ? null : Math.round(stats.lcp),
        cls: Number(stats.cls.toFixed(3)),
        resources: resources.length,
        transferKB: Math.round(
          (nav.transferSize + resources.reduce((sum, r) => sum + r.transferSize, 0)) / 1024,
        ),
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

  private async metrics(): Promise<Record<string, number>> {
    const { metrics } = await this.cdp.send('Performance.getMetrics');
    return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
  }
}
