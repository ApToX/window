import type { z } from 'zod';
import type { CommunicationType } from './endpoint.js';
import type { eliminationResultSchema, ScanReceivedEvent } from './events.js';
import type { scanResultSchema } from './validation.js';

/** A file hash, hex, either case: MD5, SHA-1, SHA-224, SHA-256, SHA-384 or SHA-512 (32 to 128 characters). */
export const HASH_PATTERN =
  /^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{56}|[0-9a-f]{64}|[0-9a-f]{96}|[0-9a-f]{128})$/i;

/**
 * Any hash Window may hold: 32 to 128 hex characters, as the hash-analyzer column CHECK allows.
 * Used where an existing hash comes back (events, `terminate_result`, removing from the list); new
 * reports and list entries use HASH_PATTERN.
 */
export const STORED_HASH_PATTERN = /^[0-9a-f]{32,128}$/i;

/** Lowercases and de-duplicates hashes; Window stores and compares them in lowercase. */
export function normalizeHashes(hashes: readonly string[]): string[] {
  const uniqueHashes = new Set<string>();
  for (const hash of hashes) {
    uniqueHashes.add(hash.toLowerCase());
  }
  return [...uniqueHashes];
}

export type ScanResult = z.output<typeof scanResultSchema>;

export type EliminationResult = z.output<typeof eliminationResultSchema>;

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
