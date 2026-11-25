import { z } from 'zod';
import { CommunicationType, FINAL_ELIMINATION_STATUSES } from './endpoint.js';
import { type EventMap, ROUTING_KEY, type RoutingKey } from './messaging.js';
import { hashSchema, isoDateTimeSchema, uuidSchema } from './validation.js';

const hashListSchema = z.array(hashSchema);

export const eliminationResultSchema = z.object({
  hash: hashSchema,
  status: z.enum(FINAL_ELIMINATION_STATUSES),
});

/**
 * Unknown fields are ignored (z.object, not z.strictObject), so a producer may add an optional
 * field before its consumers are deployed. The payload types below are derived from these schemas,
 * so a type cannot declare a field its schema would strip. `publish` is typed with the schema
 * output, so a transform here must not change a field's type. Field notes live on the payload
 * types: the declaration build drops comments inside these literals.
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
} satisfies Record<RoutingKey, z.ZodType>;

type PayloadOf<K extends RoutingKey> = EventMap[K];

/**
 * `commandId`: the `scan` command this report answers, if any; tcp-commander closes it.
 * `receivedAt`: when Window received the report; this, not processing time, is the endpoint's
 * "last seen".
 */
export type ScanReceivedEvent = PayloadOf<typeof ROUTING_KEY.ScanReceived>;

/** The `scan` command stays open until a report answers it. */
export type ScanRequestedEvent = PayloadOf<typeof ROUTING_KEY.ScanRequested>;

export type ScanPersistedEvent = PayloadOf<typeof ROUTING_KEY.ScanPersisted>;

export type ScanAnalyzedEvent = PayloadOf<typeof ROUTING_KEY.ScanAnalyzed>;

/**
 * `commandId`: stable id of the resulting `terminate` command, so redelivery never sends it twice.
 */
export type ThreatsDetectedEvent = PayloadOf<typeof ROUTING_KEY.ThreatsDetected>;

/** `receivedAt`: when Window received the answer; it counts as contact. */
export type EliminationReportedEvent = PayloadOf<typeof ROUTING_KEY.EliminationReported>;

/**
 * `connectionId`: identifies this connection, so a late event of an older connection changes nothing.
 * `connectedUntil`: the connection counts as open until then unless a presence event extends it, so
 * a connection whose `endpoint.disconnected` was lost (a crashed instance) expires on its own.
 */
export type EndpointConnectedEvent = PayloadOf<typeof ROUTING_KEY.EndpointConnected>;

export type EndpointDisconnectedEvent = PayloadOf<typeof ROUTING_KEY.EndpointDisconnected>;

/** Published periodically to extend each listed connection's `connectedUntil`. */
export type ConnectionsPresentEvent = PayloadOf<typeof ROUTING_KEY.ConnectionsPresent>;

export type HashesUpdatedEvent = PayloadOf<typeof ROUTING_KEY.HashesUpdated>;
