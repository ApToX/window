import { useSyncExternalStore } from 'react';

const TICK_MS = 30_000;

// One timer for every component that shows a time relative to now, running while any is mounted.
const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === undefined) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      listeners.forEach((notify) => notify());
    }, TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/**
 * The current time, re-rendering every 30 s, so relative times and overdue marks move on even
 * when the data behind them does not change.
 */
export function useNow(): number {
  return useSyncExternalStore(subscribe, () => now);
}
