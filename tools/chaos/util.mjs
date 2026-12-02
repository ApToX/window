import { setTimeout as delay } from 'node:timers/promises';

export const sleep = (ms) => delay(Math.max(0, ms));

/** Like `sleep`, but returns early (without throwing) once `signal` is aborted. */
export const wait = (ms, signal) =>
  delay(Math.max(0, ms), undefined, { signal }).catch(() => undefined);

export const log = (message) => console.log(`${new Date().toISOString().slice(11, 23)} ${message}`);

/** A seeded generator (mulberry32), so the same SEED replays the same fault sequence. */
export function seededRandom(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    pick: (items) => items[Math.floor(next() * items.length)],
    between: (min, max) => min + next() * (max - min),
  };
}
