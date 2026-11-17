import {
  addMaliciousHash,
  listMaliciousHashes,
  removeMaliciousHash,
} from '../helpers/api-client.ts';
import { LOAD_TEST_HASH_DESCRIPTION, randomHash } from '../helpers/test-data.ts';

/** The first page of the Malicious hashes page, as the UI loads it. */
const FIRST_PAGE = { page: 1, pageSize: 25 };

/**
 * An analyst opening the malicious list, adding a hash and removing it again. Each change makes
 * every hash-analyzer instance reload the whole list, so this is the expensive write (architecture
 * § 12.2, item 12). The hash is removed in the same iteration, so the list does not grow.
 */
export function hashListChanges(): void {
  listMaliciousHashes(FIRST_PAGE);

  const hash = randomHash();
  if (!addMaliciousHash(hash, LOAD_TEST_HASH_DESCRIPTION)) {
    return;
  }
  removeMaliciousHash(hash);
}
