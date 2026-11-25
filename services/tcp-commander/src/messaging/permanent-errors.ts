import { isPermanentDbError } from '@window/database';
import { NonRetryableError } from '@window/messaging';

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
