/**
 * Sorts Postgres failures by what retrying can do: nothing (bad data, so park the message) or
 * everything once the server is back (an outage, so wait without using up attempts).
 */

const UNAVAILABLE_CODES = new Set([
  // Postgres SQLSTATEs: the server is out of resources, overloaded, shutting down or restarting.
  // Not 53400 (configuration_limit_exceeded) nor 53200 (out_of_memory): one oversized message can
  // cause those on every retry, and it must be parked instead of retried forever.
  '53000', // insufficient_resources
  '53100', // disk_full
  '53300', // too_many_connections
  '57014', // query_canceled: our statement_timeout, i.e. a saturated server (see ADR-009)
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

/**
 * node-postgres errors without a code: a dropped socket, a connect timeout, a broken client, a
 * server that answered neither the query nor its `statement_timeout` (`query_timeout`).
 */
const UNCODED_UNAVAILABLE_MESSAGE =
  /^(Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error|Query read timeout)/;

/**
 * True for errors that fail the same way on every retry: bad data (SQLSTATE class 22) and
 * constraint violations (class 23), including inside `cause` or `AggregateError`. Consumers park
 * such messages at once.
 */
export function isPermanentDbError(error: unknown): boolean {
  return matchesOrWrapsMatch(error, isPermanentError, new WeakSet());
}

/**
 * True when Postgres could not be reached or dropped the connection, so the same work will
 * succeed once it is back. The message bus retries such failures without using up attempts.
 */
export function isDbUnavailable(error: unknown): boolean {
  return matchesOrWrapsMatch(error, isUnavailableError, new WeakSet());
}

/** node-postgres' client-side `query_timeout`: the statement may still occupy the connection. */
export function isQueryReadTimeout(error: unknown): boolean {
  return matchesOrWrapsMatch(
    error,
    (candidate) => messageOf(candidate) === 'Query read timeout',
    new WeakSet(),
  );
}

/**
 * Checks the error, then the errors it wraps. `alreadyChecked` stops a cycle of `cause`s; it is
 * created per call by the exported checks, so `errors.some(isDbUnavailable)` stays safe.
 */
function matchesOrWrapsMatch(
  error: unknown,
  matches: (error: object) => boolean,
  alreadyChecked: WeakSet<object>,
): boolean {
  if (!isObject(error) || alreadyChecked.has(error)) {
    return false;
  }
  alreadyChecked.add(error);

  if (matches(error)) {
    return true;
  }
  for (const wrappedError of wrappedErrorsOf(error)) {
    if (matchesOrWrapsMatch(wrappedError, matches, alreadyChecked)) {
      return true;
    }
  }
  return false;
}

function isPermanentError(error: object): boolean {
  const code = codeOf(error);
  return code.startsWith('22') || code.startsWith('23');
}

function isUnavailableError(error: object): boolean {
  const code = codeOf(error);
  const message = messageOf(error);

  // Class 08 is "connection exception", except 08P01: a protocol violation is a bug.
  if (code.startsWith('08') && code !== '08P01') {
    return true;
  }
  if (UNAVAILABLE_CODES.has(code)) {
    return true;
  }
  // 55000 also covers unrelated misuse; only this message means the database is closed.
  if (code === '55000' && message.includes('not currently accepting connections')) {
    return true;
  }
  return UNCODED_UNAVAILABLE_MESSAGE.test(message);
}

/**
 * Node and drivers wrap the network error: in `cause`, or in AggregateError.errors (one per
 * address tried, e.g. IPv6 and IPv4 for localhost).
 */
function wrappedErrorsOf(error: object): unknown[] {
  const wrappedErrors: unknown[] = [];
  if ('cause' in error) {
    wrappedErrors.push(error.cause);
  }
  if ('errors' in error && Array.isArray(error.errors)) {
    wrappedErrors.push(...error.errors);
  }
  return wrappedErrors;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/** A SQLSTATE such as `23505`, or a Node code such as `ECONNREFUSED`; empty when there is none. */
function codeOf(error: unknown): string {
  if (isObject(error) && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return '';
}

function messageOf(error: object): string {
  if ('message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return '';
}
