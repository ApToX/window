import { StringDecoder } from 'node:string_decoder';
import {
  type EndpointFrame,
  FINAL_ELIMINATION_STATUSES,
  type FinalEliminationStatus,
  HASH_PATTERN,
  ISO_DATE_TIME_WITH_OFFSET,
  normalizeHashes,
} from '@window/contracts';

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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new ProtocolError(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

function hashes(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((hash) => typeof hash === 'string' && HASH_PATTERN.test(hash))
  ) {
    throw new ProtocolError(`${field} must be an array of hex hashes`);
  }
  return normalizeHashes(value as string[]);
}

function isoDate(value: unknown, field: string): string {
  const time =
    typeof value === 'string' && ISO_DATE_TIME_WITH_OFFSET.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(time)) {
    throw new ProtocolError(`${field} must be an ISO-8601 date with a timezone offset`);
  }
  return new Date(time).toISOString();
}

function optionalIsoDate(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : isoDate(value, field);
}

/** Parses and validates one line sent by an endpoint device. */
export function parseEndpointFrame(line: string): EndpointFrame {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new ProtocolError('Frame is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null) {
    throw new ProtocolError('Frame must be a JSON object');
  }

  switch (raw.type) {
    case 'hello':
      return {
        type: 'hello',
        endpointUuid: uuid(raw.endpointUuid, 'endpointUuid'),
        nextExpectedAt: optionalIsoDate(raw.nextExpectedAt, 'nextExpectedAt'),
      };

    case 'scan_result':
      return {
        type: 'scan_result',
        commandId: raw.commandId === undefined ? undefined : uuid(raw.commandId, 'commandId'),
        scanId: uuid(raw.scanId, 'scanId'),
        hashes: hashes(raw.hashes, 'hashes'),
        nextExpectedAt: isoDate(raw.nextExpectedAt, 'nextExpectedAt'),
      };

    case 'terminate_result': {
      const results = Array.isArray(raw.results) ? raw.results : [];
      const valid = results.every(
        (result: { hash?: unknown; status?: unknown }) =>
          typeof result?.hash === 'string' &&
          HASH_PATTERN.test(result.hash) &&
          FINAL_ELIMINATION_STATUSES.includes(result.status as FinalEliminationStatus),
      );
      if (!Array.isArray(raw.results) || !valid) {
        throw new ProtocolError('results must be [{ hash, status: eliminated | failed }]');
      }
      return {
        type: 'terminate_result',
        commandId: uuid(raw.commandId, 'commandId'),
        scanId: uuid(raw.scanId, 'scanId'),
        results: results.map((result: { hash: string; status: FinalEliminationStatus }) => ({
          hash: result.hash.toLowerCase(),
          status: result.status,
        })),
        nextExpectedAt: optionalIsoDate(raw.nextExpectedAt, 'nextExpectedAt'),
      };
    }

    default:
      throw new ProtocolError(`Unknown frame type ${String(raw.type)}`);
  }
}
