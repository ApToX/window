import pg from 'pg';
import { isQueryReadTimeout } from './errors.js';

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
  /**
   * Longest a statement may run: the server cancels it (SQLSTATE 57014), and a server that does
   * not answer at all fails the query shortly after (`Query read timeout`). Default 30 s; 0 turns
   * both off (for migrations).
   */
  queryTimeoutMs?: number;
  logger?: Pick<Console, 'warn'>;
}

/** Client-side backstop after the server-side `statement_timeout`, for a server that went silent. */
const QUERY_READ_TIMEOUT_GRACE_MS = 5_000;

/** `Database` over a `pg` connection pool. */
export class PgDatabase implements Database {
  private readonly pool: pg.Pool;
  private closing?: Promise<void>;

  constructor(connectionString: string, options: PgDatabaseOptions = {}) {
    const logger = options.logger ?? console;
    const queryTimeoutMs = options.queryTimeoutMs ?? 30_000;
    if (!Number.isSafeInteger(queryTimeoutMs) || queryTimeoutMs < 0) {
      throw new RangeError(`queryTimeoutMs must be a non-negative integer, got ${queryTimeoutMs}`);
    }
    this.pool = new pg.Pool({
      connectionString,
      max: options.maxConnections ?? 10,
      // Without a limit, connecting to an unreachable host waits for the OS TCP timeout (minutes).
      connectionTimeoutMillis: options.connectTimeoutMs ?? 10_000,
      // A stuck query must not hold a connection (and its locks) forever.
      statement_timeout: queryTimeoutMs > 0 ? queryTimeoutMs : undefined,
      query_timeout: queryTimeoutMs > 0 ? queryTimeoutMs + QUERY_READ_TIMEOUT_GRACE_MS : undefined,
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

    // Once released, the connection may serve someone else's transaction: a leaked `tx` must not.
    let finished = false;
    const tx: Queryable = {
      query: async <R>(sql: string, params?: unknown[]) => {
        if (finished) {
          throw new Error('Cannot query: the transaction already ended');
        }
        const result = await client.query(sql, params);
        return toQueryResult<R>(result);
      },
    };

    let rolledBack = true;
    try {
      await client.query('BEGIN');
      const result = await work(tx);
      // Before COMMIT/ROLLBACK is queued: a statement queued after it would run in autocommit.
      finished = true;
      await client.query('COMMIT');
      return result;
    } catch (error) {
      finished = true;
      // After a client-side timeout the statement still occupies the connection: a ROLLBACK
      // would queue behind it, so the connection is destroyed instead (which ends the transaction).
      rolledBack = !isQueryReadTimeout(error) && (await rollbackQuietly(client));
      throw connectionError ?? error;
    } finally {
      client.off('error', rememberConnectionError);
      // A connection that broke, or whose transaction may still be open, must not be reused:
      // `release(true)` destroys it instead of returning it to the pool.
      const mustDestroyConnection = connectionError !== undefined || !rolledBack;
      client.release(mustDestroyConnection);
    }
  }

  /** Ends the pool; safe to call again (pg throws on a second `end()`). */
  close(): Promise<void> {
    this.closing ??= this.pool.end();
    return this.closing;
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

/** At most 63 bytes: Postgres silently truncates longer names. */
const SQL_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** Guards schema names, which are interpolated into SQL because they cannot be parameters. */
export function assertIdentifier(name: string): string {
  if (!SQL_IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return name;
}
