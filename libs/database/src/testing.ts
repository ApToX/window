import { randomUUID } from 'node:crypto';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import { type Database, PgDatabase, type Queryable, type QueryResult } from './database.js';

type Executor = Pick<PGlite, 'query' | 'exec'> | Pick<Transaction, 'query' | 'exec'>;

/**
 * Runs parameterless SQL through `exec`, which (like `pg`) accepts several statements at once,
 * so migrations behave the same as in production. PGlite reports `affectedRows = 0` for a SELECT,
 * where `pg` reports the row count, hence the fallback to `rows.length`.
 */
async function run<T>(
  executor: Executor,
  sql: string,
  params?: unknown[],
): Promise<QueryResult<T>> {
  if (params && params.length > 0) {
    const result = await executor.query<T>(sql, params);
    return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
  }
  const results = await executor.exec(sql);
  const last = results.at(-1);
  return {
    rows: (last?.rows ?? []) as T[],
    rowCount: last?.affectedRows || last?.rows.length || 0,
  };
}

/**
 * An in-process Postgres (PGlite, Postgres compiled to WebAssembly) for integration tests.
 * It runs the same SQL as production without Docker.
 */
export async function createInProcessDatabase(): Promise<Database> {
  const pglite = await PGlite.create();

  return {
    query: <T>(sql: string, params?: unknown[]) => run<T>(pglite, sql, params),
    transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
      pglite.transaction((tx) =>
        work({ query: <R>(sql: string, params?: unknown[]) => run<R>(tx, sql, params) }),
      ),
    close: () => pglite.close(),
  };
}

/** Server for the real-Postgres tests, e.g. `postgres://window:window@localhost:5433/window`. */
export const POSTGRES_SERVER_URL = process.env.POSTGRES_SERVER_URL;

/**
 * A new, empty database on a real Postgres server, for tests that need concurrent connections
 * (PGlite has one, so it never runs two transactions at once). `drop()` closes and deletes it.
 */
export async function createServerDatabase(
  serverUrl: string,
  maxConnections = 10,
): Promise<{ db: Database; drop: () => Promise<void> }> {
  const name = `window_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new PgDatabase(serverUrl, { maxConnections: 1 });
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (error) {
    await admin.close();
    throw error;
  }
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const db = new PgDatabase(url.toString(), { maxConnections });

  return {
    db,
    drop: async () => {
      try {
        await db.close();
      } finally {
        try {
          // FORCE ends connections a failed test (or a failed close) left open, so no database
          // is leaked.
          await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
        } finally {
          await admin.close();
        }
      }
    },
  };
}
