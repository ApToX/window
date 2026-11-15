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

export interface DatabaseLogger {
  warn(message: string): void;
}

export interface PgDatabaseOptions {
  maxConnections?: number;
  /** Fails a connection attempt (and a wait for a free pooled one) after this long. */
  connectTimeoutMs?: number;
  logger?: DatabaseLogger;
}

export class PgDatabase implements Database {
  private readonly pool: pg.Pool;
  private readonly logger: DatabaseLogger;

  constructor(connectionString: string, options: PgDatabaseOptions = {}) {
    this.logger = options.logger ?? console;
    this.pool = new pg.Pool({
      connectionString,
      max: options.maxConnections ?? 10,
      // Without it, connecting to an unreachable host waits for the OS TCP timeout (minutes).
      connectionTimeoutMillis: options.connectTimeoutMs ?? 10_000,
    });
    // An idle connection the server dropped (Postgres restarting) is discarded by the pool; the
    // next query opens a new one. Without a listener, this event crashes the process.
    this.pool.on('error', (error) => {
      this.logger.warn(`Postgres dropped an idle connection: ${error.message}`);
    });
  }

  async query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    const result = await this.pool.query(sql, params);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
  }

  async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    // A connection dropped while checked out emits on the client, not the pool; without a
    // listener that crashes the process. The next statement then fails with only "not
    // queryable", so the connection's own error is kept: it says why (e.g. 57P01).
    let dropped: Error | undefined;
    const onError = (error: Error): void => {
      // The first event is the server's reason; "Connection terminated" follows when the socket closes.
      dropped ??= error;
    };
    client.on('error', onError);
    const tx: Queryable = {
      query: async <R>(sql: string, params?: unknown[]) => {
        const result = await client.query(sql, params);
        return { rows: result.rows as R[], rowCount: result.rowCount ?? 0 };
      },
    };

    let rollbackFailure: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        rollbackFailure = toError(rollbackError);
        if (!dropped) {
          this.logger.warn(
            `Rollback failed, discarding the connection: ${rollbackFailure.message}`,
          );
        }
      }
      throw dropped ?? error;
    } finally {
      client.off('error', onError);
      // A truthy argument destroys the connection instead of returning it to the pool.
      client.release(dropped ?? rollbackFailure);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** Guards schema names, which are interpolated into SQL because they cannot be parameters. */
export function assertIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return name;
}

/** The `code` of a Postgres or Node error (a SQLSTATE such as `23505`, or `ECONNREFUSED`). */
function codeOf(error: object): string {
  return 'code' in error && typeof error.code === 'string' ? error.code : '';
}

function messageOf(error: object): string {
  return 'message' in error && typeof error.message === 'string' ? error.message : '';
}

/**
 * True for Postgres errors that will fail the same way on every retry: bad data (class 22) and
 * constraint violations (class 23). Consumers park such messages instead of retrying them.
 */
export function isPermanentDbError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = codeOf(error);
  return code.startsWith('22') || code.startsWith('23');
}

/** SQLSTATEs of a server that is shutting down, restarting or full. */
const PG_UNAVAILABLE_CODES = new Set([
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);

/** Node errors of a server that cannot be reached. */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
]);

/** node-postgres errors that carry no code: a dropped socket, a connect timeout, a broken client. */
const UNCODED_UNAVAILABLE =
  /^Connection terminated|^timeout exceeded when trying to connect|^Client has encountered a connection error/;

/**
 * True when Postgres could not be reached or dropped the connection, so the same work will
 * succeed once it is back. The message bus retries such failures without using up attempts.
 */
export function isDbUnavailable(error: unknown): boolean {
  return unavailable(error, new Set());
}

function unavailable(error: unknown, seen: Set<object>): boolean {
  if (typeof error !== 'object' || error === null || seen.has(error)) {
    return false;
  }
  seen.add(error);

  const code = codeOf(error);
  const message = messageOf(error);
  if (
    // Class 08 is "connection exception", except 08P01: a protocol violation is a bug, not an outage.
    (code.startsWith('08') && code !== '08P01') ||
    PG_UNAVAILABLE_CODES.has(code) ||
    NETWORK_ERROR_CODES.has(code) ||
    // 55000 also covers unrelated misuse; only this message means the database is closed.
    (code === '55000' && message.includes('not currently accepting connections')) ||
    UNCODED_UNAVAILABLE.test(message)
  ) {
    return true;
  }

  // Drivers and Node wrap the network error: in `cause`, or in AggregateError.errors (one per
  // address tried, e.g. IPv6 and IPv4 for localhost).
  const nested = [
    'cause' in error ? error.cause : undefined,
    ...('errors' in error && Array.isArray(error.errors) ? error.errors : []),
  ];
  return nested.some((inner) => unavailable(inner, seen));
}
