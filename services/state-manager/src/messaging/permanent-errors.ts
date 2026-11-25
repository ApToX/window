import { isDbUnavailable, isPermanentDbError } from '@window/database';
import { NonRetryableError } from '@window/messaging';

/**
 * Runs a handler, turning database errors that no retry can fix (bad data, constraint
 * violations) into NonRetryableError, so the message is parked instead of retried.
 */
export async function parkOnPermanentDbError<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    // An outage wins: the message must wait for the database, not be parked.
    if (isPermanentDbError(error) && !isDbUnavailable(error)) {
      throw new NonRetryableError(reasonOf(error));
    }
    throw error;
  }
}

/** An AggregateError's own message is often empty; its inner errors say what failed. */
function reasonOf(error: unknown): string {
  if (error instanceof AggregateError) {
    return error.errors.map(reasonOf).join('; ');
  }
  return String((error as Error).message);
}
