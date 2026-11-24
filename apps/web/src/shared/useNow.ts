import { useSyncExternalStore } from 'react';

const TICK_MS = 30_000;
/** How long one reading of the clock is reused, so React sees a stable snapshot. */
const RESOLUTION_MS = 1_000;

// One timer for every component that shows a time relative to now, running while any is mounted.
const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => listeners.forEach((notify) => notify()), TICK_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

// Read on every render, not only on ticks, so data that arrives between two ticks is measured
// against the actual time (a time 20 s old must not read "in 10 seconds"). Two reads straddling
// the 1 s step can differ; React then renders once more, which is harmless.
function getSnapshot(): number {
  const current = Date.now();
  // Either way: the clock can be set back.
  if (Math.abs(current - now) >= RESOLUTION_MS) {
    now = current;
  }
  return now;
}

/**
 * The current time, re-rendering every 30 s, so relative times and overdue marks move on even
 * when the data behind them does not change.
 */
export function useNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot);
}
