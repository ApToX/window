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

/** `Database` over a `pg` connection pool. */
export class PgDatabase implements Database {
  private readonly pool: pg.Pool;

  constructor(
    connectionString: string,
    {
      maxConnections = 10,
      // Without a limit, connecting to an unreachable host waits for the OS TCP timeout (minutes).
      connectTimeoutMs = 10_000,
      logger = console,
    }: { maxConnections?: number; connectTimeoutMs?: number; logger?: Pick<Console, 'warn'> } = {},
  ) {
    this.pool = new pg.Pool({
      connectionString,
      max: maxConnections,
      connectionTimeoutMillis: connectTimeoutMs,
    });
    // An idle connection the server dropped (a Postgres restart) is discarded by the pool and the
    // next query opens a new one. Without a listener, this event crashes the process.
    this.pool.on('error', (error) =>
      logger.warn(`Postgres dropped an idle connection: ${error.message}`),
    );
  }

  async query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    return toResult(await this.pool.query(sql, params));
  }

  async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    // While checked out, a dropped connection emits on the client, not the pool; without a
    // listener that crashes the process. The first error is the server's reason (e.g. 57P01);
    // the next statement would only fail with "not queryable", so that is what we rethrow.
    let lost: Error | undefined;
    const onError = (error: Error): void => {
      lost ??= error;
    };
    client.on('error', onError);
    let rolledBack = true;
    try {
      await client.query('BEGIN');
      const result = await work({
        query: async <R>(sql: string, params?: unknown[]) =>
          toResult<R>(await client.query(sql, params)),
      });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      rolledBack = await client.query('ROLLBACK').then(
        () => true,
        () => false,
      );
      throw lost ?? error;
    } finally {
      client.off('error', onError);
      // A truthy argument destroys the connection instead of returning it to the pool.
      client.release(lost ?? !rolledBack);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}

function toResult<T>(result: pg.QueryResult): QueryResult<T> {
  return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** Guards schema names, which are interpolated into SQL because they cannot be parameters. */
export function assertIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return name;
}
