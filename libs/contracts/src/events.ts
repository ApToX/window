import { z } from 'zod';
import { CommunicationType, FINAL_ELIMINATION_STATUSES } from './endpoint.js';
import { type EventMap, ROUTING_KEY, type RoutingKey } from './messaging.js';
import { isoDateTimeSchema, MAX_SCAN_HASHES, storedHashSchema, uuidSchema } from './validation.js';

// Every hash list in an event comes from one scan report. The loose pattern lets events about any
// stored hash be delivered, whatever its length.
const hashListSchema = z.array(storedHashSchema).max(MAX_SCAN_HASHES);

/** tcp-commander splits a larger set over several `connections.present` events. */
export const MAX_PRESENT_CONNECTIONS = 10_000;

export const eliminationResultSchema = z.object({
  hash: storedHashSchema,
  status: z.enum(FINAL_ELIMINATION_STATUSES, { error: 'must be eliminated or failed' }),
});

/**
 * Unknown fields are ignored (z.object, not z.strictObject), so a producer may add an optional
 * field before its consumers are deployed. `publish` is typed with the schema output, so a
 * transform here must not change a field's type.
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
    results: z.array(eliminationResultSchema).max(MAX_SCAN_HASHES),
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
    connections: z
      .array(z.object({ endpointUuid: uuidSchema, connectionId: uuidSchema }))
      .max(MAX_PRESENT_CONNECTIONS),
  }),
  [ROUTING_KEY.HashesUpdated]: z.object({ changedAt: isoDateTimeSchema }),
  [ROUTING_KEY.CommandsPending]: z.object({ endpointUuid: uuidSchema }),
} satisfies Record<RoutingKey, z.ZodType>;

type PayloadOf<K extends RoutingKey> = EventMap[K];

/** `receivedAt`, not the processing time, is the endpoint's "last seen". */
export type ScanReceivedEvent = PayloadOf<typeof ROUTING_KEY.ScanReceived>;

export type ScanRequestedEvent = PayloadOf<typeof ROUTING_KEY.ScanRequested>;

export type ScanPersistedEvent = PayloadOf<typeof ROUTING_KEY.ScanPersisted>;

export type ScanAnalyzedEvent = PayloadOf<typeof ROUTING_KEY.ScanAnalyzed>;

/** `commandId` is the `terminate` command's id, so redelivery never sends it twice. */
export type ThreatsDetectedEvent = PayloadOf<typeof ROUTING_KEY.ThreatsDetected>;

export type EliminationReportedEvent = PayloadOf<typeof ROUTING_KEY.EliminationReported>;

/**
 * `connectionId` lets a late event of an older connection change nothing. `connectedUntil` makes a
 * connection whose `endpoint.disconnected` was lost (a crashed instance) expire on its own.
 */
export type EndpointConnectedEvent = PayloadOf<typeof ROUTING_KEY.EndpointConnected>;

export type EndpointDisconnectedEvent = PayloadOf<typeof ROUTING_KEY.EndpointDisconnected>;

export type ConnectionsPresentEvent = PayloadOf<typeof ROUTING_KEY.ConnectionsPresent>;

export type HashesUpdatedEvent = PayloadOf<typeof ROUTING_KEY.HashesUpdated>;

/**
 * tcp-commander stored a command for the endpoint; every tcp-commander instance sends it now if it
 * holds the endpoint's connection, instead of on its next sweep.
 */
export type CommandsPendingEvent = PayloadOf<typeof ROUTING_KEY.CommandsPending>;
