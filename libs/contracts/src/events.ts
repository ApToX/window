import { z } from 'zod';
import { CommunicationType, FINAL_ELIMINATION_STATUSES } from './endpoint.js';
import { type EventMap, ROUTING_KEY, type RoutingKey } from './messaging.js';
import { hashSchema, isoDateTimeSchema, uuidSchema } from './validation.js';

const hashes = z.array(hashSchema);

/**
 * Payload schema of every event, checked by `MessageBus` before a handler runs; a payload that
 * fails is parked. Unknown fields are ignored (z.object, not z.strictObject), so a producer may
 * add an optional field before its consumers are deployed.
 */
export const EVENT_SCHEMAS = {
  [ROUTING_KEY.ScanReceived]: z.object({
    scanId: uuidSchema,
    commandId: uuidSchema.optional(),
    endpointUuid: uuidSchema,
    hashes,
    nextExpectedAt: isoDateTimeSchema,
    communicationType: z.enum(CommunicationType),
    receivedAt: isoDateTimeSchema,
  }),
  [ROUTING_KEY.ScanRequested]: z.object({
    commandId: uuidSchema,
    endpointUuid: uuidSchema,
    requestedAt: isoDateTimeSchema,
  }),
  [ROUTING_KEY.ScanPersisted]: z.object({ scanId: uuidSchema, endpointUuid: uuidSchema, hashes }),
  [ROUTING_KEY.ScanAnalyzed]: z.object({
    scanId: uuidSchema,
    endpointUuid: uuidSchema,
    maliciousHashes: hashes,
  }),
  [ROUTING_KEY.ThreatsDetected]: z.object({
    commandId: uuidSchema,
    scanId: uuidSchema,
    endpointUuid: uuidSchema,
    hashes,
  }),
  [ROUTING_KEY.EliminationReported]: z.object({
    commandId: uuidSchema,
    scanId: uuidSchema,
    endpointUuid: uuidSchema,
    results: z.array(z.object({ hash: hashSchema, status: z.enum(FINAL_ELIMINATION_STATUSES) })),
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
} satisfies { [K in RoutingKey]: z.ZodType<EventMap[K], unknown> };
