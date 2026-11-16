import { test as base, type Page } from '@playwright/test';
import { type Metrics, ResourceMonitor, type TrackedRequest } from './resource-monitor';
import {
  installCollectors,
  type LoadReport,
  readLoadTimings,
  readPageStats,
  resetPageStats,
} from './web-vitals';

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

/**
 * Measures what the client spends (CPU, frames, memory, network) while a page does something.
 * Specs get one from the `probe` fixture below; each step is wrapped in `measure`:
 *
 *   await probe.measure('open dialog', () => button.click(), 500);
 *
 * Chromium only (uses the DevTools protocol).
 */
export class PerfProbe {
  readonly reports: PhaseReport[] = [];

  private constructor(
    readonly page: Page,
    private readonly monitor: ResourceMonitor,
  ) {}

  /** Call before the first navigation, so the in-page collectors run from the start. */
  static async attach(page: Page): Promise<PerfProbe> {
    const monitor = await ResourceMonitor.attach(page);
    await page.addInitScript(installCollectors);
    return new PerfProbe(page, monitor);
  }

  /** Runs `action`, waits `settleMs` more (to catch the work it triggers), and reports the cost. */
  async measure(
    phase: string,
    action: () => Promise<unknown> = async () => {},
    settleMs = 0,
  ): Promise<PhaseReport> {
    await resetPageStats(this.page);
    this.monitor.clearRequests();
    const metricsBefore = await this.monitor.metrics();
    const startedAt = Date.now();

    await action();
    if (settleMs > 0) {
      await this.page.waitForTimeout(settleMs);
    }

    const wallMs = Date.now() - startedAt;
    const metricsAfter = await this.monitor.metrics();
    const pageStats = await readPageStats(this.page);
    await this.monitor.collectGarbage();
    const metricsAfterGc = await this.monitor.metrics();

    const report: PhaseReport = {
      phase,
      wallMs,
      cpu: cpuReport(metricsBefore, metricsAfter, wallMs),
      longTasks: longTasksReport(pageStats.longTasks),
      frames: framesReport(pageStats.frames),
      memory: memoryReport(metricsAfter, metricsAfterGc),
      network: networkReport(this.monitor.trackedRequests()),
    };
    this.reports.push(report);
    return report;
  }

  /** Navigation and paint timings of the current document (call after it loaded). */
  loadTimings(): Promise<LoadReport> {
    return readLoadTimings(this.page);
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
}

/**
 * `test` for perf specs: gives each test a `probe` attached before the first navigation, and
 * afterwards prints its phases as a table and attaches them as `perf.json` to the HTML report.
 */
export const test = base.extend<{ probe: PerfProbe }>({
  probe: async ({ page }, use, testInfo) => {
    const probe = await PerfProbe.attach(page);
    await use(probe);

    console.log(`\n${testInfo.title}`);
    console.table(probe.table());
    await testInfo.attach('perf.json', {
      body: JSON.stringify(probe.reports, null, 2),
      contentType: 'application/json',
    });
  },
});

export { expect } from '@playwright/test';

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
