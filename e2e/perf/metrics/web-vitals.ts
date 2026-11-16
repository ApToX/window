import type { Page } from '@playwright/test';

/** Collected inside the page by `installCollectors`, read back as `window.__perf`. */
export interface PageStats {
  /** Durations of tasks over 50 ms, in ms. */
  longTasks: number[];
  /** Time between consecutive animation frames, in ms. */
  frames: number[];
  lcp: number | null;
  cls: number;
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

/**
 * Runs in the page before any of its scripts (pass it to `page.addInitScript`). Serialized into
 * the page, so it must not use anything from this module.
 */
export function installCollectors(): void {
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

/** Starts the next phase's long tasks and frames from empty. */
export async function resetPageStats(page: Page): Promise<void> {
  await page.evaluate(() => {
    const stats = (window as unknown as { __perf?: PageStats }).__perf;
    if (stats) {
      stats.longTasks.length = 0;
      stats.frames.length = 0;
    }
  });
}

export function readPageStats(page: Page): Promise<PageStats> {
  return page.evaluate(() => (window as unknown as { __perf: PageStats }).__perf);
}

/** Navigation and paint timings of the current document (call after it loaded). */
export async function readLoadTimings(page: Page): Promise<LoadReport> {
  // Paint entries can land after `load` and `networkidle`; null if none came within 5 s.
  await page
    .waitForFunction(
      () => (window as unknown as { __perf: PageStats }).__perf.lcp !== null,
      undefined,
      { timeout: 5_000 },
    )
    .catch(() => {});

  // Runs in the page, so it cannot call this module's helpers.
  return page.evaluate(() => {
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
