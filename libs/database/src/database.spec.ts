import { assertIdentifier, PgDatabase } from './database.js';

describe('assertIdentifier', () => {
  it('accepts the longest name Postgres keeps (63 bytes)', () => {
    expect(assertIdentifier('a'.repeat(63))).toBe('a'.repeat(63));
  });

  it('rejects a longer name, which Postgres would silently truncate', () => {
    expect(() => assertIdentifier('a'.repeat(64))).toThrow('Invalid SQL identifier');
  });
});

describe('PgDatabase.close', () => {
  it('can be called twice, e.g. by close() and then Nest', async () => {
    // The pool connects lazily, so no server is needed to close it.
    const db = new PgDatabase('postgres://nobody@127.0.0.1:1/none');

    await db.close();
    await expect(db.onModuleDestroy()).resolves.toBeUndefined();
  });
});
