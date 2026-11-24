import type { z } from 'zod';
import type { CommunicationType } from './endpoint.js';
import type { EliminationReportedEvent, ScanReceivedEvent } from './events.js';
import type { scanResultSchema } from './validation.js';

/** A file hash: MD5 to SHA-512, hex, either case. */
export const HASH_PATTERN = /^[0-9a-f]{32,128}$/i;

/** Lowercases and de-duplicates hashes; Window stores and compares them in lowercase. */
export function normalizeHashes(hashes: readonly string[]): string[] {
  const uniqueHashes = new Set<string>();
  for (const hash of hashes) {
    uniqueHashes.add(hash.toLowerCase());
  }
  return [...uniqueHashes];
}

/** Scan result reported by an endpoint device over REST (or TCP); see scanResultSchema. */
export type ScanResult = z.output<typeof scanResultSchema>;

/** Outcome reported by an endpoint for one hash of a `terminate` command; see `elimination.reported`. */
export type EliminationResult = EliminationReportedEvent['results'][number];

/** Builds the `scan.received` event for a report, normalised the same way for REST and TCP. */
export function toScanReceivedEvent(
  report: ScanResult,
  communicationType: CommunicationType,
): ScanReceivedEvent {
  return {
    scanId: report.scanId.toLowerCase(),
    commandId: report.commandId?.toLowerCase(),
    endpointUuid: report.endpointUuid.toLowerCase(),
    hashes: normalizeHashes(report.hashes),
    nextExpectedAt: new Date(report.nextExpectedAt).toISOString(),
    communicationType,
    receivedAt: new Date().toISOString(),
  };
}

/** Message id of a `scan.received` event; a re-sent report (same scanId) gets the same one. */
export function scanReceivedMessageId(scanId: string): string {
  return `scan:${scanId}`;
}
