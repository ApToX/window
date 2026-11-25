import { z } from 'zod';
import { eliminationResultSchema } from './events.js';
import { isoDateTimeSchema, MAX_SCAN_HASHES, scanResultSchema, uuidSchema } from './validation.js';

/**
 * TCP protocol between tcp-commander and endpoint devices.
 *
 * The endpoint opens one long-lived connection and sends `hello` first. Each frame is a single
 * JSON object terminated by `\n` (newline-delimited JSON).
 */

/**
 * Frames sent by an endpoint device, validated and normalised. Unlike the REST body, unknown
 * fields are ignored (z.object, not z.strictObject).
 *
 * - `hello` comes first and only once.
 * - `scan_result` has the REST report's fields except `endpointUuid`, known from `hello`. Its
 *   `commandId` is set when it answers a `scan` command, absent for a report sent on its own.
 * - `terminate_result` answers a `terminate` command: one final outcome per hash.
 */
export const endpointFrameSchema = z.discriminatedUnion(
  'type',
  [
    z.object({
      type: z.literal('hello'),
      endpointUuid: uuidSchema,
      nextExpectedAt: isoDateTimeSchema.optional(),
    }),
    z.object({
      type: z.literal('scan_result'),
      ...scanResultSchema.omit({ endpointUuid: true }).shape,
    }),
    z.object({
      type: z.literal('terminate_result'),
      commandId: uuidSchema,
      scanId: uuidSchema,
      results: z
        .array(eliminationResultSchema)
        .max(MAX_SCAN_HASHES, { error: `must hold at most ${MAX_SCAN_HASHES} results` }),
      nextExpectedAt: isoDateTimeSchema.optional(),
    }),
  ],
  { error: 'Unknown frame type' },
);

/** A frame sent by an endpoint device, as `endpointFrameSchema` returns it. */
export type EndpointFrame = z.output<typeof endpointFrameSchema>;

/** Frames sent by Window. */
export type WindowFrame =
  | { type: 'welcome' }
  | { type: 'scan'; commandId: string }
  | { type: 'terminate'; commandId: string; scanId: string; hashes: string[] }
  /** The referenced report is durably queued; the endpoint may forget it. */
  | { type: 'ack'; ref: string }
  /** The referenced report was not accepted; the endpoint should send it again later. */
  | { type: 'error'; ref?: string; message: string };
