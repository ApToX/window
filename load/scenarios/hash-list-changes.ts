import { addMaliciousHash, removeMaliciousHash } from '../helpers/api-client.ts';
import { LOAD_TEST_HASH_DESCRIPTION, randomHash } from '../helpers/test-data.ts';

/**
 * An analyst adding a hash to the malicious list and removing it again. Each change makes every
 * hash-analyzer instance reload the whole list, so this is the expensive write (architecture
 * § 12.2, item 12). The hash is removed in the same iteration, so the list does not grow.
 */
export function hashListChanges(): void {
  const hash = randomHash();
  if (!addMaliciousHash(hash, LOAD_TEST_HASH_DESCRIPTION)) {
    return;
  }
  removeMaliciousHash(hash);
}
