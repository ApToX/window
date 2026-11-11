import type { CommunicationType, FinalEliminationStatus } from './endpoint.js';

/** A file hash: MD5 to SHA-512, hex, either case. */
export const HASH_PATTERN = /^[0-9a-f]{32,128}$/i;

/** Lowercases and de-duplicates hashes; Window stores and compares them in lowercase. */
export function normalizeHashes(hashes: readonly string[]): string[] {
  return [...new Set(hashes.map((hash) => hash.toLowerCase()))];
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

/** `scan.received`: a scan result arrived over REST or TCP. Published by api-gateway and tcp-commander. */
export interface ScanReceivedEvent {
  scanId: string;
  /** The `scan` command this report answers, if any; tcp-commander closes it. */
  commandId?: string;
  endpointUuid: string;
  hashes: string[];
  nextExpectedAt: string;
  communicationType: CommunicationType;
  /** When Window received the report; this, not processing time, is the endpoint's "last seen". */
  receivedAt: string;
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

/**
 * `scan.requested`: a `scan` command was queued for an endpoint and stays open until a report
 * answers it. Published by tcp-commander.
 */
export interface ScanRequestedEvent {
  commandId: string;
  endpointUuid: string;
  requestedAt: string;
}

/** `scan.persisted`: the scan is stored and its hashes need analysing. Published by state-manager. */
export interface ScanPersistedEvent {
  scanId: string;
  endpointUuid: string;
  hashes: string[];
}

/** `scan.analyzed`: verdicts for one scan. Published by hash-analyzer. */
export interface ScanAnalyzedEvent {
  scanId: string;
  endpointUuid: string;
  maliciousHashes: string[];
}

/** `threats.detected`: malicious hashes must be terminated. Published by state-manager. */
export interface ThreatsDetectedEvent {
  /** Stable id of the resulting `terminate` command, so redelivery never sends it twice. */
  commandId: string;
  scanId: string;
  endpointUuid: string;
  hashes: string[];
}

/** `elimination.reported`: an endpoint answered a `terminate` command. Published by tcp-commander. */
export interface EliminationReportedEvent {
  commandId: string;
  scanId: string;
  endpointUuid: string;
  results: EliminationResult[];
  /** When Window received the answer; it counts as contact. */
  receivedAt: string;
  nextExpectedAt?: string;
}

/**
 * `endpoint.connected`: an endpoint said `hello` over TCP. Registers an endpoint seen for the
 * first time. Published by tcp-commander.
 */
export interface EndpointConnectedEvent {
  endpointUuid: string;
  /** Identifies this connection, so a late event of an older connection changes nothing. */
  connectionId: string;
  connectedAt: string;
  /**
   * The connection counts as open until then unless a presence event extends it, so a
   * connection whose `endpoint.disconnected` was lost (a crashed instance) expires on its own.
   */
  connectedUntil: string;
  nextExpectedAt?: string;
}

/** `endpoint.disconnected`: an endpoint's TCP connection closed. Published by tcp-commander. */
export interface EndpointDisconnectedEvent {
  endpointUuid: string;
  connectionId: string;
  disconnectedAt: string;
}

/**
 * `connections.present`: the connections one tcp-commander instance still holds, published
 * periodically to extend their `connectedUntil`.
 */
export interface ConnectionsPresentEvent {
  at: string;
  connectedUntil: string;
  connections: { endpointUuid: string; connectionId: string }[];
}

/** `hashes.updated`: the known-malicious list changed; every hash-analyzer instance reloads. */
export interface HashesUpdatedEvent {
  changedAt: string;
}
