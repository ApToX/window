import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { Database, Queryable, QueryResult } from './database.js';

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
export async function createTestDatabase(): Promise<Database> {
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
