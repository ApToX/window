import type { ScanResult } from '@window/contracts';

/** Executed files per report, besides EICAR: 1 to this many. */
const MAX_EXECUTED_FILES = 10;
/** How far ahead each report sets its endpoint's next expected time. */
const NEXT_REPORT_IN_MINUTES = 10;

/** In hash-analyzer's seed list, so a report containing it has one threat. */
export const EICAR_MD5 = '44d88612fea8a8f36de82e1278abb02f';

/** Marks the hashes a load test adds, so leftovers from an aborted run are easy to find. */
export const LOAD_TEST_HASH_DESCRIPTION = 'load-test';

/** What `setup()` hands every virtual user: the endpoint fleet that reports. */
export interface FleetData {
  endpointUuids: string[];
}

export function newEndpointFleet(count: number): FleetData {
  const endpointUuids: string[] = [];
  for (let index = 0; index < count; index++) {
    endpointUuids.push(crypto.randomUUID());
  }
  return { endpointUuids };
}

/** A SHA-256-shaped hash that is on no list. */
export function randomHash(): string {
  return crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
}

/**
 * A scan report as an endpoint sends it: a handful of executed files, plus EICAR when `malicious`.
 * Every report has a new `scanId`, so none is mistaken for a resend.
 */
export function buildScanReport(endpointUuid: string, malicious: boolean): ScanResult {
  const executedFileCount = 1 + Math.floor(Math.random() * MAX_EXECUTED_FILES);
  const hashes: string[] = [];
  for (let index = 0; index < executedFileCount; index++) {
    hashes.push(randomHash());
  }
  if (malicious) {
    hashes.push(EICAR_MD5);
  }

  return {
    scanId: crypto.randomUUID(),
    endpointUuid,
    hashes,
    nextExpectedAt: inMinutes(NEXT_REPORT_IN_MINUTES),
  };
}

export function pickRandom<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

/** Seconds a person spends looking at a page before the next click. */
export function thinkTimeSeconds(): number {
  return 2 + Math.random() * 3;
}

function inMinutes(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}
