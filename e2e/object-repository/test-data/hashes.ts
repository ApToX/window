/** Hashes in hash-analyzer's seed list, so a report containing one has one threat. */
export const SEEDED_MALICIOUS_HASHES = {
  EICAR_MD5: '44d88612fea8a8f36de82e1278abb02f',
};

/** Descriptions the tests give the hashes they add to the malicious list. */
export const HASH_DESCRIPTIONS = {
  E2E_DROPPER: 'E2E dropper',
  /** Marks the hashes a perf run seeds, so leftovers from an aborted run are easy to find. */
  PERF_TEST: 'perf-test',
};
