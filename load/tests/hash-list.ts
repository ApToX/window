import type { Options } from 'k6/options';
import { PROFILE } from '../config/profiles.ts';
import { COMMON_THRESHOLDS, HASH_LIST_THRESHOLDS } from '../config/thresholds.ts';
import { requireReadyStack } from '../helpers/api-client.ts';

/** Changes to the malicious list; every change reloads the list on each hash-analyzer instance. */
export const options: Options = {
  scenarios: {
    hashListChanges: { ...PROFILE.hashListChanges, exec: 'hashListChanges' },
  },
  thresholds: { ...COMMON_THRESHOLDS, ...HASH_LIST_THRESHOLDS },
};

export function setup(): void {
  requireReadyStack();
}

export { hashListChanges } from '../scenarios/hash-list-changes.ts';
