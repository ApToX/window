import { NonRetryableError } from '@window/messaging';
import { parkOnPermanentDbError } from './permanent-errors.js';

function pgError(code: string): Error {
  return Object.assign(new Error(`pg ${code}`), { code });
}

describe('parkOnPermanentDbError', () => {
  it('parks a constraint violation', async () => {
    await expect(
      parkOnPermanentDbError(() => Promise.reject(pgError('23505'))),
    ).rejects.toBeInstanceOf(NonRetryableError);
  });

  it('does not park when the same error also reports an outage, which must wait instead', async () => {
    const mixed = new AggregateError([pgError('23505'), pgError('57P01')], 'several failures');

    await expect(parkOnPermanentDbError(() => Promise.reject(mixed))).rejects.toBe(mixed);
  });
});
