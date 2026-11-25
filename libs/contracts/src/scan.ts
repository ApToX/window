import type { CommunicationType, FinalEliminationStatus } from './endpoint.js';
import type { ScanReceivedEvent } from './events.js';

/** A file hash, hex, either case: MD5, SHA-1, SHA-224, SHA-256, SHA-384 or SHA-512 (32 to 128 characters). */
export const HASH_PATTERN =
  /^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{56}|[0-9a-f]{64}|[0-9a-f]{96}|[0-9a-f]{128})$/i;

/**
 * Any hash Window may already hold: 32 to 128 hex characters, as accepted before HASH_PATTERN and
 * as the hash-analyzer column CHECK still allows. Used where an existing hash comes back (events,
 * `terminate_result`, removing from the list); new reports and list entries use HASH_PATTERN.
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

/** Scan result reported by an endpoint device over REST (or TCP). */
export interface ScanResult {
  /** Id of this scan, generated on the endpoint so a retried report is recognised as the same scan. */
  scanId: string;
  /** Set when the report answers a `scan` command received over TCP. */
  commandId?: string;
  /** UUID generated on the endpoint device. */
  endpointUuid: string;
  /** Hashes of the files which executed on the endpoint. */
  hashes: string[];
  /** When the endpoint will contact Window next, ISO-8601. */
  nextExpectedAt: string;
}

/** Outcome reported by an endpoint for one hash of a `terminate` command. */
export interface EliminationResult {
  hash: string;
  status: FinalEliminationStatus;
}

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
