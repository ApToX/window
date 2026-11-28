import { expect } from '@playwright/test';
import type { PhaseReport } from '../metrics/perf-probe';
import { PERF_PROFILE } from './profiles';

/**
 * Upper limits per phase. Generous on purpose: they catch regressions (the pre-fix UI used
 * 14–33 % CPU while polling, with 1–3 s freezes), not machine-to-machine noise.
 */
export const BUDGET = {
  pollingCpuPct: 10,
  /** List requests while polling: one per 10 s refresh, plus the one that opens the page. */
  pollingListRequests: Math.floor(PERF_PROFILE.POLLING_MS / 10_000) + 1,
  // A single worst task or frame varies 2× between runs on a busy machine; CPU % is steadier.
  maxLongTaskMs: 1000,
  maxFrameMs: 1000,
  openDialogMs: 1500,
  hoverTooltipMs: 1000,
  /** Web Vitals' "good" limits. */
  lcpMs: 2500,
  cls: 0.1,
};

/**
 * Checks a phase against the budget: its own CPU or duration limit when given, and always the
 * longest task, the longest frame and failed requests. Soft, so one run reports every phase.
 */
export function expectWithinBudget(
  report: PhaseReport,
  limits: { cpuPct?: number; wallMs?: number },
): void {
  const label = report.phase;
  if (limits.cpuPct !== undefined) {
    expect.soft(report.cpu.busyPct, `${label}: CPU %`).toBeLessThan(limits.cpuPct);
  }
  if (limits.wallMs !== undefined) {
    expect.soft(report.wallMs, `${label}: duration`).toBeLessThan(limits.wallMs);
  }
  expect.soft(report.longTasks.maxMs, `${label}: longest task`).toBeLessThan(BUDGET.maxLongTaskMs);
  expect.soft(report.frames.maxMs, `${label}: longest frame`).toBeLessThan(BUDGET.maxFrameMs);
  expect.soft(report.network.failed, `${label}: failed requests`).toBe(0);
}
