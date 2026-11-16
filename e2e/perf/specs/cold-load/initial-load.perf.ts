import { BUDGET } from '../../config/thresholds';
import { expect, test } from '../../metrics/perf-probe';

test.describe('cold load', () => {
  test('initial load', async ({ page, probe }) => {
    await probe.measure('load home page', () => page.goto('/', { waitUntil: 'networkidle' }));
    const loadTimings = await probe.loadTimings();
    console.log('load timings', loadTimings);

    expect.soft(loadTimings.lcpMs ?? Infinity, 'LCP').toBeLessThan(BUDGET.lcpMs);
    expect.soft(loadTimings.cls, 'CLS').toBeLessThan(BUDGET.cls);
  });
});
