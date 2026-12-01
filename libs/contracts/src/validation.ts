import { z } from 'zod';
import { HASH_PATTERN, normalizeHashes, STORED_HASH_PATTERN } from './scan.js';

/** One message per problem, prefixed with its field path (`hashes 0 must be …`), as the API returns them. */
export function issueMessages(error: z.ZodError): string[] {
  const messages: string[] = [];
  for (const issue of error.issues) {
    const fieldPath = issue.path.map(String).join(' ');
    if (fieldPath === '') {
      messages.push(issue.message);
    } else {
      messages.push(`${fieldPath} ${issue.message}`);
    }
  }
  return messages;
}

/** Most hashes one scan report may carry, over REST or TCP. */
export const MAX_SCAN_HASHES = 10_000;

/**
 * ISO-8601 date-time with an explicit `Z` or `±hh:mm` offset. Endpoints must send one: without an
 * offset, `Date.parse` reads the time in the server's local timezone. Hours stop at 23 (no `T24:00`).
 */
const ISO_DATE_TIME_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/i;

/** How far ahead `nextExpectedAt` may be; a later time is clamped to it, so it cannot keep an endpoint Active. */
export const MAX_NEXT_EXPECTED_DAYS = 30;

/** An RFC 9562 UUID, lowercased. */
export const uuidSchema = z.uuid({ error: 'must be a UUID' }).toLowerCase();

/** A file hash, MD5 to SHA-512, lowercased; Window stores and compares hashes in lowercase. */
export const hashSchema = z
  .string()
  .regex(HASH_PATTERN, { error: 'must be a hex hash of 32, 40, 56, 64, 96 or 128 characters' })
  .toLowerCase();

/** A hash Window may hold (STORED_HASH_PATTERN), lowercased. */
export const storedHashSchema = z
  .string()
  .regex(STORED_HASH_PATTERN, { error: 'must be a 32-128 character hex hash' })
  .toLowerCase();

const FIRST_STORABLE_TIME = Date.parse('0001-01-01T00:00:00Z');
const FIRST_FIVE_DIGIT_YEAR = Date.parse('+010000-01-01T00:00:00Z');

/**
 * `Date.parse` rolls an impossible day over (`2026-02-30` is 2 March), so the calendar day must
 * survive a round trip. Runs only on a string that matched ISO_DATE_TIME_WITH_OFFSET.
 */
function isRealDate(value: string): boolean {
  // In UTC (after the offset) the year must stay 0001-9999: Postgres has no year 0, and a
  // five-digit year would not match this schema again when the date travels in an event.
  const time = Date.parse(value);
  if (!(time >= FIRST_STORABLE_TIME && time < FIRST_FIVE_DIGIT_YEAR)) {
    return false;
  }
  const calendarDay = value.slice(0, 10);
  const roundTrippedDay = new Date(`${calendarDay}T00:00:00Z`).toISOString().slice(0, 10);
  return roundTrippedDay === calendarDay;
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
 * A later time is clamped to MAX_NEXT_EXPECTED_DAYS ahead rather than refused, so the report,
 * hello or elimination result is not lost over it.
 */
export const nextExpectedAtSchema = isoDateTimeSchema.transform((value) => {
  const latest = Date.now() + MAX_NEXT_EXPECTED_DAYS * 24 * 60 * 60 * 1000;
  return Date.parse(value) > latest ? new Date(latest).toISOString() : value;
});

/**
 * A scan report: the body of `POST /scan-results`, which rejects unknown fields. The TCP
 * `scan_result` frame carries the same fields except `endpointUuid`, known from `hello`.
 */
export const scanResultSchema = z.strictObject({
  /** Generated on the endpoint, so a retried report is recognised and counted once. */
  scanId: uuidSchema,
  /** Set when this report answers a `scan` command received over TCP; `null` means absent. */
  commandId: uuidSchema
    .nullish()
    .transform((id) => id ?? undefined)
    // No runtime effect: only makes ScanResult's key optional (`commandId?:`) after the transform.
    .optional(),
  /** UUID generated on the endpoint device, not on Window. */
  endpointUuid: uuidSchema,
  /** Hashes of the files which executed on the endpoint, de-duplicated; empty when nothing ran. */
  hashes: z
    .array(hashSchema)
    .max(MAX_SCAN_HASHES, { error: `must hold at most ${MAX_SCAN_HASHES} hashes` })
    .transform(normalizeHashes),
  /** When this endpoint will contact Window next. */
  nextExpectedAt: nextExpectedAtSchema,
});
