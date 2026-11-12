import { StringDecoder } from 'node:string_decoder';
import {
  type EndpointFrame,
  FINAL_ELIMINATION_STATUSES,
  HASH_PATTERN,
  ISO_DATE_TIME_WITH_OFFSET,
  normalizeHashes,
} from '@window/contracts';
import { z } from 'zod';

/** Raised for a frame that breaks the protocol; the connection gets an `error` frame. */
export class ProtocolError extends Error {
  override readonly name = 'ProtocolError';
}

/**
 * Splits a TCP byte stream into newline-delimited frames.
 * TCP has no message boundaries, so one chunk may hold part of a frame or several frames.
 */
export class FrameDecoder {
  private buffer = '';
  /** Holds back the bytes of a UTF-8 character split across two chunks. */
  private readonly utf8 = new StringDecoder('utf8');

  constructor(private readonly maxFrameBytes: number) {}

  /** Returns the complete lines in `chunk`, keeping any trailing partial line for the next call. */
  push(chunk: Buffer | string): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.utf8.write(chunk);
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';

    if (Buffer.byteLength(this.buffer) > this.maxFrameBytes) {
      throw new ProtocolError(`Frame exceeds ${this.maxFrameBytes} bytes`);
    }
    return lines.map((line) => line.trim()).filter((line) => line.length > 0);
  }
}

const uuid = z.uuid({ error: 'must be a UUID' }).toLowerCase();
const hash = z.string().regex(HASH_PATTERN, { error: 'must be a 32-128 character hex hash' });
const isoDate = z
  .string()
  .regex(ISO_DATE_TIME_WITH_OFFSET, { error: 'must be an ISO-8601 date with a timezone offset' })
  .refine((value) => !Number.isNaN(Date.parse(value)), { error: 'must be a valid date' })
  .transform((value) => new Date(value).toISOString());

const endpointFrameSchema: z.ZodType<EndpointFrame> = z.discriminatedUnion(
  'type',
  [
    z.object({
      type: z.literal('hello'),
      endpointUuid: uuid,
      nextExpectedAt: isoDate.optional(),
    }),
    z.object({
      type: z.literal('scan_result'),
      commandId: uuid.optional(),
      scanId: uuid,
      hashes: z.array(hash).transform(normalizeHashes),
      nextExpectedAt: isoDate,
    }),
    z.object({
      type: z.literal('terminate_result'),
      commandId: uuid,
      scanId: uuid,
      results: z.array(
        z.object({
          hash: hash.toLowerCase(),
          status: z.enum(FINAL_ELIMINATION_STATUSES, { error: 'must be eliminated or failed' }),
        }),
      ),
      nextExpectedAt: isoDate.optional(),
    }),
  ],
  { error: 'Unknown frame type' },
);

/**
 * Parses and validates one line sent by an endpoint device.
 * Throws a `ProtocolError` naming the first problem only, so the `error` frame stays short.
 */
export function parseEndpointFrame(line: string): EndpointFrame {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new ProtocolError('Frame is not valid JSON');
  }

  const result = endpointFrameSchema.safeParse(raw);
  if (!result.success) {
    const [issue] = result.error.issues;
    // An unknown or missing `type` is reported at path `type`; its message already says so.
    const field = issue.code === 'invalid_union' ? '' : issue.path.join('.');
    throw new ProtocolError(field ? `${field} ${issue.message}` : issue.message);
  }
  return result.data;
}
