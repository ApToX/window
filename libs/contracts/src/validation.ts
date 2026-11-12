import { z } from 'zod';
import { ISO_DATE_TIME_WITH_OFFSET } from './endpoint.js';
import { HASH_PATTERN, normalizeHashes, type ScanResult } from './scan.js';

/** Most hashes one scan report may carry, over REST or TCP. */
export const MAX_SCAN_HASHES = 10_000;

/** An RFC 9562 UUID, lowercased. */
export const uuidSchema = z.uuid({ error: 'must be a UUID' }).toLowerCase();

/** A file hash, MD5 to SHA-512, lowercased; Window stores and compares hashes in lowercase. */
export const hashSchema = z
  .string()
  .regex(HASH_PATTERN, { error: 'must be a 32-128 character hex hash' })
  .toLowerCase();

/** `Date.parse` rolls an impossible day over (`2026-02-30` is 2 March), so the day is checked too. */
function isRealDate(value: string): boolean {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day));
  return (
    !Number.isNaN(Date.parse(value)) &&
    date.getUTCMonth() === month! - 1 &&
    date.getUTCDate() === day
  );
}

/** An ISO-8601 date with a `Z` or `±hh:mm` offset, normalised to UTC (`toISOString`). */
export const isoDateTimeSchema = z
  .string()
  .regex(ISO_DATE_TIME_WITH_OFFSET, { error: 'must be an ISO-8601 date with a timezone offset' })
  .refine(isRealDate, { error: 'must be a valid date' })
  .transform((value) => new Date(value).toISOString());

/**
 * A scan report: the body of `POST /scan-results`, which rejects unknown fields. The TCP
 * `scan_result` frame carries the same fields except `endpointUuid`, known from `hello`.
 */
export const scanResultSchema = z.strictObject({
  /** Generated on the endpoint, so a retried report is recognised and counted once. */
  scanId: uuidSchema,
  /** Set when this report answers a `scan` command received over TCP. */
  commandId: uuidSchema.optional(),
  /** UUID generated on the endpoint device, not on Window. */
  endpointUuid: uuidSchema,
  /** Hashes of the files which executed on the endpoint, de-duplicated; empty when nothing ran. */
  hashes: z
    .array(hashSchema)
    .max(MAX_SCAN_HASHES, { error: `must hold at most ${MAX_SCAN_HASHES} hashes` })
    .transform(normalizeHashes),
  /** When this endpoint will contact Window next. */
  nextExpectedAt: isoDateTimeSchema,
}) satisfies z.ZodType<ScanResult, unknown>;
