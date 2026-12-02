import { z } from 'zod';
import { eliminationResultSchema } from './events.js';
import {
  MAX_SCAN_HASHES,
  nextExpectedAtSchema,
  scanResultSchema,
  uuidSchema,
} from './validation.js';

/**
 * TCP protocol between tcp-commander and endpoint devices.
 *
 * The endpoint opens one long-lived connection and sends `hello` first. Each frame is a single
 * JSON object terminated by `\n` (newline-delimited JSON).
 */

// Unlike the REST body, unknown fields are ignored (z.object, not z.strictObject). A
// `scan_result` has no `commandId` when the endpoint sends it on its own.
export const endpointFrameSchema = z.discriminatedUnion(
  'type',
  [
    z.object({
      type: z.literal('hello'),
      endpointUuid: uuidSchema,
      nextExpectedAt: nextExpectedAtSchema.optional(),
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
      nextExpectedAt: nextExpectedAtSchema.optional(),
    }),
  ],
  { error: 'Unknown frame type' },
);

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
