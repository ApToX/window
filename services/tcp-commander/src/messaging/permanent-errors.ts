import { isPermanentDbError } from '@window/database';
import { NonRetryableError } from '@window/messaging';

/**
 * Runs a handler, turning database errors that no retry can fix (bad data, constraint
 * violations) into NonRetryableError, so the message is parked instead of retried.
 */
export async function parkOnPermanentDbError<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isPermanentDbError(error)) {
      throw new NonRetryableError(String((error as Error).message), { cause: error });
    }
    throw error;
  }
}
