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

export interface PgDatabaseOptions {
  maxConnections?: number;
  connectTimeoutMs?: number;
  logger?: Pick<Console, 'warn'>;
}

/** `Database` over a `pg` connection pool. */
export class PgDatabase implements Database {
  private readonly pool: pg.Pool;

  constructor(connectionString: string, options: PgDatabaseOptions = {}) {
    const logger = options.logger ?? console;
    this.pool = new pg.Pool({
      connectionString,
      max: options.maxConnections ?? 10,
      // Without a limit, connecting to an unreachable host waits for the OS TCP timeout (minutes).
      connectionTimeoutMillis: options.connectTimeoutMs ?? 10_000,
    });
    // An idle connection the server dropped (a Postgres restart) is discarded by the pool and the
    // next query opens a new one. Without a listener, this event crashes the process.
    this.pool.on('error', (error) => {
      logger.warn(`Postgres dropped an idle connection: ${error.message}`);
    });
  }

  async query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    const result = await this.pool.query(sql, params);
    return toQueryResult<T>(result);
  }

  async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();

    // While checked out, a dropped connection emits on the client, not the pool; without a
    // listener that crashes the process. The first error is the server's reason (e.g. 57P01);
    // the next statement would only fail with "not queryable", so that is what we rethrow.
    let connectionError: Error | undefined;
    const rememberConnectionError = (error: Error): void => {
      if (!connectionError) {
        connectionError = error;
      }
    };
    client.on('error', rememberConnectionError);

    const tx: Queryable = {
      query: async <R>(sql: string, params?: unknown[]) => {
        const result = await client.query(sql, params);
        return toQueryResult<R>(result);
      },
    };

    let rolledBack = true;
    try {
      await client.query('BEGIN');
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      rolledBack = await rollbackQuietly(client);
      throw connectionError ?? error;
    } finally {
      client.off('error', rememberConnectionError);
      // A connection that broke, or whose transaction may still be open, must not be reused:
      // `release(true)` destroys it instead of returning it to the pool.
      const mustDestroyConnection = connectionError !== undefined || !rolledBack;
      client.release(mustDestroyConnection);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}

/** Returns false when the rollback itself failed, e.g. because the connection is gone. */
async function rollbackQuietly(client: pg.PoolClient): Promise<boolean> {
  try {
    await client.query('ROLLBACK');
    return true;
  } catch {
    return false;
  }
}

function toQueryResult<T>(result: pg.QueryResult): QueryResult<T> {
  return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
}

const SQL_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** Guards schema names, which are interpolated into SQL because they cannot be parameters. */
export function assertIdentifier(name: string): string {
  if (!SQL_IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return name;
}
