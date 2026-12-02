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
  private bufferBytes = 0;
  /** Holds back the bytes of a UTF-8 character split across two chunks. */
  private readonly utf8 = new StringDecoder('utf8');

  constructor(private readonly maxFrameBytes: number) {}

  /**
   * The limit counts the decoded UTF-8, so an invalid byte counts as the 3 bytes of U+FFFD.
   * Sockets pass Buffers; a string chunk must not split a surrogate pair, or it is overcounted.
   */
  push(chunk: Buffer | string): string[] {
    // Only the new chunk is split and measured, so a frame dripped in tiny chunks costs linear work.
    const lines = (typeof chunk === 'string' ? chunk : this.utf8.write(chunk)).split('\n');
    const tail = lines.pop() ?? '';
    if (lines.length > 0) {
      lines[0] = this.buffer + lines[0];
      this.buffer = '';
      this.bufferBytes = 0;
    }
    this.buffer += tail;
    this.bufferBytes += Buffer.byteLength(tail);

    if (
      this.bufferBytes > this.maxFrameBytes ||
      lines.some((line) => Buffer.byteLength(line) > this.maxFrameBytes)
    ) {
      this.buffer = '';
      this.bufferBytes = 0;
      this.utf8.end();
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
