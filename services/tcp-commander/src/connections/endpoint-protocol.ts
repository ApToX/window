import { StringDecoder } from 'node:string_decoder';
import {
  type EndpointFrame,
  FINAL_ELIMINATION_STATUSES,
  MAX_SCAN_HASHES,
  nextExpectedAtSchema,
  scanResultSchema,
  storedHashSchema,
  uuidSchema,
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

// Unlike the REST body, a frame's unknown fields are ignored (z.object, not z.strictObject).
const endpointFrameSchema = z.discriminatedUnion(
  'type',
  [
    z.object({
      type: z.literal('hello'),
      endpointUuid: uuidSchema,
      nextExpectedAt: nextExpectedAtSchema.optional(),
    }),
    z.object({
      type: z.literal('scan_result'),
      // The same rules as a REST report; the endpoint is the one that said hello.
      ...scanResultSchema.omit({ endpointUuid: true }).shape,
    }),
    z.object({
      type: z.literal('terminate_result'),
      commandId: uuidSchema,
      scanId: uuidSchema,
      results: z
        .array(
          z.object({
            // A terminate may name any stored hash, including one of a non-standard length.
            hash: storedHashSchema,
            status: z.enum(FINAL_ELIMINATION_STATUSES, { error: 'must be eliminated or failed' }),
          }),
        )
        // elimination.reported holds at most this many, so refuse more here, not after the ack.
        .max(MAX_SCAN_HASHES, { error: `must hold at most ${MAX_SCAN_HASHES} results` }),
      nextExpectedAt: nextExpectedAtSchema.optional(),
    }),
  ],
  { error: 'Unknown frame type' },
) satisfies z.ZodType<EndpointFrame, unknown>;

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
    const field = issue.code === 'invalid_union' ? '' : issue.path.map(String).join('.');
    throw new ProtocolError(field ? `${field} ${issue.message}` : issue.message);
  }
  return result.data;
}
