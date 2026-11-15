/**
 * Sorts Postgres failures by what retrying can do: nothing (bad data, so park the message) or
 * everything once the server is back (an outage, so wait without using up attempts).
 */

/**
 * True for errors that fail the same way on every retry: bad data (SQLSTATE class 22) and
 * constraint violations (class 23). Consumers park such messages at once.
 */
export function isPermanentDbError(error: unknown): boolean {
  const code = codeOf(error);
  return code.startsWith('22') || code.startsWith('23');
}

/**
 * True when Postgres could not be reached or dropped the connection, so the same work will
 * succeed once it is back. The message bus retries such failures without using up attempts.
 */
export function isDbUnavailable(error: unknown): boolean {
  return unavailable(error, new WeakSet());
}

/** `seen` stops a cycle of `cause`s; private so `errors.some(isDbUnavailable)` stays safe. */
function unavailable(error: unknown, seen: WeakSet<object>): boolean {
  if (!isObject(error) || seen.has(error)) {
    return false;
  }
  seen.add(error);

  const code = codeOf(error);
  const message = messageOf(error);
  if (
    // Class 08 is "connection exception", except 08P01: a protocol violation is a bug.
    (code.startsWith('08') && code !== '08P01') ||
    UNAVAILABLE_CODES.has(code) ||
    // 55000 also covers unrelated misuse; only this message means the database is closed.
    (code === '55000' && message.includes('not currently accepting connections')) ||
    UNCODED_UNAVAILABLE.test(message)
  ) {
    return true;
  }

  // Node and drivers wrap the network error: in `cause`, or in AggregateError.errors (one per
  // address tried, e.g. IPv6 and IPv4 for localhost).
  const nested = [
    'cause' in error ? error.cause : undefined,
    ...('errors' in error && Array.isArray(error.errors) ? error.errors : []),
  ];
  return nested.some((inner) => unavailable(inner, seen));
}

const UNAVAILABLE_CODES = new Set([
  // Postgres SQLSTATEs: the server is shutting down, restarting or full.
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  // Node: the server cannot be reached.
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
]);

/** node-postgres errors without a code: a dropped socket, a connect timeout, a broken client. */
const UNCODED_UNAVAILABLE =
  /^(Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error)/;

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/** A SQLSTATE such as `23505`, or a Node code such as `ECONNREFUSED`; empty when there is none. */
function codeOf(error: unknown): string {
  return isObject(error) && 'code' in error && typeof error.code === 'string' ? error.code : '';
}

function messageOf(error: object): string {
  return 'message' in error && typeof error.message === 'string' ? error.message : '';
}
