import pg from 'pg';

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

/** The slice of Postgres the services use; implemented by `pg` in production and PGlite in tests. */
export interface Database extends Queryable {
  /** Runs `work` in one transaction, committing on success and rolling back on any error. */
  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export class PgDatabase implements Database {
  private readonly pool: pg.Pool;

  constructor(connectionString: string, maxConnections = 10) {
    this.pool = new pg.Pool({ connectionString, max: maxConnections });
    // An idle connection the server dropped (Postgres restarting) is discarded by the pool; the
    // next query opens a new one. Without a listener, this event crashes the process.
    this.pool.on('error', (error) =>
      console.warn(`Postgres dropped an idle connection: ${error.message}`),
    );
  }

  async query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    const result = await this.pool.query(sql, params);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
  }

  async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    // A connection dropped while checked out emits on the client, not the pool; without a
    // listener that crashes the process. The next statement fails instead, and the broken
    // connection is destroyed on release rather than returned to the pool.
    let broken: Error | undefined;
    const onError = (error: Error) => (broken = error);
    client.on('error', onError);
    const tx: Queryable = {
      query: async <R>(sql: string, params?: unknown[]) => {
        const result = await client.query(sql, params);
        return { rows: result.rows as R[], rowCount: result.rowCount ?? 0 };
      },
    };

    try {
      await client.query('BEGIN');
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: Error) => (broken ??= rollbackError));
      throw error;
    } finally {
      client.off('error', onError);
      client.release(broken);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** Guards schema names, which are interpolated into SQL because they cannot be parameters. */
export function assertIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return name;
}

/**
 * True for Postgres errors that will fail the same way on every retry: bad data (class 22) and
 * constraint violations (class 23). Consumers park such messages instead of retrying them.
 */
export function isPermanentDbError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}

/** Postgres shutting down, restarting or out of connection slots; and the network errors. */
const UNAVAILABLE_CODES = new Set([
  '57P01',
  '57P02',
  '57P03',
  '53300',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
]);

/**
 * True when Postgres could not be reached or dropped the connection, so the same work will
 * succeed once it is back. The message bus retries such failures without using up attempts.
 */
export function isDbUnavailable(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof message === 'string' ? message : '';
  if (typeof code === 'string') {
    return (
      code.startsWith('08') ||
      UNAVAILABLE_CODES.has(code) ||
      // 55000 also covers unrelated misuse; only this message means the database is closed.
      (code === '55000' && text.includes('not currently accepting connections'))
    );
  }
  // node-postgres raises these without a code.
  return /^Connection terminated|timeout exceeded when trying to connect/.test(text);
}
