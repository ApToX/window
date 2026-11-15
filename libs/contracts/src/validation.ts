import { z } from 'zod';
import { ISO_DATE_TIME_WITH_OFFSET } from './endpoint.js';
import { HASH_PATTERN, normalizeHashes, type ScanResult } from './scan.js';

/** One message per problem, prefixed with its field path (`hashes 0 must be …`), as the API returns them. */
export function issueMessages(error: z.ZodError): string[] {
  return error.issues.map((issue) => [...issue.path.map(String), issue.message].join(' '));
}

/** Most hashes one scan report may carry, over REST or TCP. */
export const MAX_SCAN_HASHES = 10_000;

/** An RFC 9562 UUID, lowercased. */
export const uuidSchema = z.uuid({ error: 'must be a UUID' }).toLowerCase();

/** A file hash, MD5 to SHA-512, lowercased; Window stores and compares hashes in lowercase. */
export const hashSchema = z
  .string()
  .regex(HASH_PATTERN, { error: 'must be a 32-128 character hex hash' })
  .toLowerCase();

/**
 * `Date.parse` rolls an impossible day over (`2026-02-30` is 2 March), so the calendar day must
 * survive a round trip. Runs only on a string that matched ISO_DATE_TIME_WITH_OFFSET.
 */
function isRealDate(value: string): boolean {
  const day = value.slice(0, 10);
  return (
    !Number.isNaN(Date.parse(value)) && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day)
  );
}

/** An ISO-8601 date with a `Z` or `±hh:mm` offset, normalised to UTC (`toISOString`). */
export const isoDateTimeSchema = z
  .string()
  .regex(ISO_DATE_TIME_WITH_OFFSET, {
    error: 'must be an ISO-8601 date with a timezone offset',
    abort: true, // one message for a malformed date, not a second "must be a valid date"
  })
  .refine(isRealDate, { error: 'must be a valid date' })
  .transform((value) => new Date(value).toISOString());

/**
 * A scan report: the body of `POST /scan-results`, which rejects unknown fields. The TCP
 * `scan_result` frame carries the same fields except `endpointUuid`, known from `hello`.
 */
export const scanResultSchema = z.strictObject({
  /** Generated on the endpoint, so a retried report is recognised and counted once. */
  scanId: uuidSchema,
  /** Set when this report answers a `scan` command received over TCP; `null` means absent. */
  commandId: uuidSchema.nullish().transform((id) => id ?? undefined),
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
