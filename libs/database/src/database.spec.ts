import pg from 'pg';
import { assertIdentifier, PgDatabase, type Queryable } from './database.js';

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

describe('PgDatabase query timeout', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function poolOptionsOf(db: PgDatabase): pg.PoolConfig {
    return (db as unknown as { pool: { options: pg.PoolConfig } }).pool.options;
  }

  it('sets the server-side timeout and a client-side backstop 5 s later', async () => {
    const db = new PgDatabase('postgres://nobody@127.0.0.1:1/none', { queryTimeoutMs: 1_000 });

    expect(poolOptionsOf(db)).toMatchObject({ statement_timeout: 1_000, query_timeout: 6_000 });
    await db.close();
  });

  it('0 turns both off, for migrations that may run long', async () => {
    const db = new PgDatabase('postgres://nobody@127.0.0.1:1/none', { queryTimeoutMs: 0 });

    expect(poolOptionsOf(db).statement_timeout).toBeUndefined();
    expect(poolOptionsOf(db).query_timeout).toBeUndefined();
    await db.close();
  });

  it.each([-1, 1.5, Number.NaN])('refuses queryTimeoutMs %s', (queryTimeoutMs) => {
    expect(() => new PgDatabase('postgres://nobody@127.0.0.1:1/none', { queryTimeoutMs })).toThrow(
      RangeError,
    );
  });

  it('destroys the connection after a client-side timeout instead of queueing a ROLLBACK', async () => {
    const statements: string[] = [];
    const release = vi.fn();
    const client = {
      on: vi.fn(),
      off: vi.fn(),
      release,
      query: vi.fn(async (sql: string) => {
        statements.push(sql);
        if (sql === 'SELECT stuck') {
          throw new Error('Query read timeout');
        }
        if (sql === 'SELECT wrapped') {
          throw new Error('handler failed', { cause: new Error('Query read timeout') });
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    vi.spyOn(pg.Pool.prototype, 'connect').mockImplementation(async () => client as never);
    const db = new PgDatabase('postgres://nobody@127.0.0.1:1/none');

    await expect(db.transaction((tx) => tx.query('SELECT stuck'))).rejects.toThrow(
      'Query read timeout',
    );

    // The stuck statement still occupies the connection: a ROLLBACK would wait behind it.
    expect(statements).toEqual(['BEGIN', 'SELECT stuck']);
    expect(release).toHaveBeenCalledWith(true);

    // Also when the handler wrapped the timeout in its own error.
    statements.length = 0;
    await expect(db.transaction((tx) => tx.query('SELECT wrapped'))).rejects.toThrow(
      'handler failed',
    );
    expect(statements).toEqual(['BEGIN', 'SELECT wrapped']);
    await db.close();
  });
});

describe('PgDatabase.transaction after the work settled', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['COMMIT', async () => undefined],
    [
      'ROLLBACK',
      async () => {
        throw new Error('handler failed');
      },
    ],
  ])('refuses a late query sent while %s is in flight', async (ending, finish) => {
    const statements: string[] = [];
    let tx!: Queryable;
    let lateQuery: Promise<unknown> | undefined;
    const client = {
      on: vi.fn(),
      off: vi.fn(),
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        statements.push(sql);
        if (sql === ending) {
          // Background code of the handler, still holding tx.
          lateQuery = tx.query('SELECT late');
          lateQuery.catch(() => undefined);
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    vi.spyOn(pg.Pool.prototype, 'connect').mockImplementation(async () => client as never);
    const db = new PgDatabase('postgres://nobody@127.0.0.1:1/none');

    await db
      .transaction(async (handle) => {
        tx = handle;
        await finish();
      })
      .catch(() => undefined);

    await expect(lateQuery).rejects.toThrow('transaction already ended');
    expect(statements).toEqual(['BEGIN', ending]);
    await db.close();
  });
});
