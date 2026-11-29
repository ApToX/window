import { z } from 'zod';
import { CommunicationType, FINAL_ELIMINATION_STATUSES } from './endpoint.js';
import { type EventMap, ROUTING_KEY, type RoutingKey } from './messaging.js';
import type { EliminationResult } from './scan.js';
import { hashSchema, isoDateTimeSchema, uuidSchema } from './validation.js';

export const eliminationResultSchema = z.object({
  hash: hashSchema,
  status: z.enum(FINAL_ELIMINATION_STATUSES, { error: 'must be eliminated or failed' }),
});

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

/**
 * `commands.pending`: tcp-commander stored a command for the endpoint; every tcp-commander
 * instance sends it now if it holds the endpoint's connection, instead of on its next sweep.
 */
export interface CommandsPendingEvent {
  endpointUuid: string;
}

const hashListSchema = z.array(hashSchema);

/**
 * Payload schema of every event above, checked by `MessageBus` before a handler runs; a payload
 * that fails is parked. Unknown fields are ignored (z.object, not z.strictObject), so a producer
 * may add an optional field before its consumers are deployed.
 */
export const EVENT_SCHEMAS = {
  [ROUTING_KEY.ScanReceived]: z.object({
    scanId: uuidSchema,
    commandId: uuidSchema.optional(),
    endpointUuid: uuidSchema,
    hashes: hashListSchema,
    nextExpectedAt: isoDateTimeSchema,
    communicationType: z.enum(CommunicationType),
    receivedAt: isoDateTimeSchema,
  }),
  [ROUTING_KEY.ScanRequested]: z.object({
    commandId: uuidSchema,
    endpointUuid: uuidSchema,
    requestedAt: isoDateTimeSchema,
  }),
  [ROUTING_KEY.ScanPersisted]: z.object({
    scanId: uuidSchema,
    endpointUuid: uuidSchema,
    hashes: hashListSchema,
  }),
  [ROUTING_KEY.ScanAnalyzed]: z.object({
    scanId: uuidSchema,
    endpointUuid: uuidSchema,
    maliciousHashes: hashListSchema,
  }),
  [ROUTING_KEY.ThreatsDetected]: z.object({
    commandId: uuidSchema,
    scanId: uuidSchema,
    endpointUuid: uuidSchema,
    hashes: hashListSchema,
  }),
  [ROUTING_KEY.EliminationReported]: z.object({
    commandId: uuidSchema,
    scanId: uuidSchema,
    endpointUuid: uuidSchema,
    results: z.array(eliminationResultSchema),
    receivedAt: isoDateTimeSchema,
    nextExpectedAt: isoDateTimeSchema.optional(),
  }),
  [ROUTING_KEY.EndpointConnected]: z.object({
    endpointUuid: uuidSchema,
    connectionId: uuidSchema,
    connectedAt: isoDateTimeSchema,
    connectedUntil: isoDateTimeSchema,
    nextExpectedAt: isoDateTimeSchema.optional(),
  }),
  [ROUTING_KEY.EndpointDisconnected]: z.object({
    endpointUuid: uuidSchema,
    connectionId: uuidSchema,
    disconnectedAt: isoDateTimeSchema,
  }),
  [ROUTING_KEY.ConnectionsPresent]: z.object({
    at: isoDateTimeSchema,
    connectedUntil: isoDateTimeSchema,
    connections: z.array(z.object({ endpointUuid: uuidSchema, connectionId: uuidSchema })),
  }),
  [ROUTING_KEY.HashesUpdated]: z.object({ changedAt: isoDateTimeSchema }),
  [ROUTING_KEY.CommandsPending]: z.object({ endpointUuid: uuidSchema }),
} satisfies { [K in RoutingKey]: z.ZodType<EventMap[K], unknown> };
