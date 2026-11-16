import { randomBytes } from 'node:crypto';

/** A SHA-256-shaped hash that is on no list, so a report containing it is clean. */
export function randomHash(): string {
  return randomBytes(32).toString('hex');
}
