import { assertIdentifier, type Database } from './database.js';

export interface Migration {
  /** Sortable, never renamed once shipped, e.g. `001-endpoints`. */
  id: string;
  sql: string;
}

export interface MigrateOptions {
  /**
   * How long to wait for another instance that is migrating the same schema. Default 10 min: the
   * waiter holds no table locks, and giving up early only crash-loops it behind a long migration.
   */
  lockTimeoutMs?: number;
  /**
   * How long one migration statement may wait for a table lock, e.g. one a running instance holds.
   * Default 15 s, below the runtime's 30 s statement timeout: a DDL statement waiting for its lock
   * queues every later query on that table, so it fails (the service restarts and retries) before
   * those queries time out.
   */
  tableLockTimeoutMs?: number;
}

/** SQLSTATE lock_not_available, raised when `lock_timeout` expires. */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Applies the not-yet-applied migrations of one service's schema, in order, in one transaction.
 * An advisory lock keeps instances that start together from migrating twice.
 *
 * @returns the ids of the migrations applied by this call.
 */
export async function migrate(
  db: Database,
  schema: string,
  migrations: readonly Migration[],
  options: MigrateOptions = {},
): Promise<string[]> {
  assertIdentifier(schema);
  assertStrictlyIncreasingIds(migrations);
  const lockTimeoutMs = positiveInteger('lockTimeoutMs', options.lockTimeoutMs ?? 600_000);
  const tableLockTimeoutMs = positiveInteger(
    'tableLockTimeoutMs',
    options.tableLockTimeoutMs ?? 15_000,
  );

  return db.transaction(async (tx) => {
    // A migration (an index build on a large table) may outlast the statement timeout meant for
    // runtime queries. Pass a PgDatabase with `queryTimeoutMs: 0` to lift the client-side one too.
    await tx.query('SET LOCAL statement_timeout = 0');
    // SET cannot take parameters; both timeouts were checked to be integers above.
    await tx.query(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
    try {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`migrate:${schema}`]);
    } catch (error) {
      if ((error as { code?: unknown }).code === LOCK_NOT_AVAILABLE) {
        throw new Error(
          `Waited more than ${lockTimeoutMs} ms for another instance to migrate schema ${schema}`,
          { cause: error },
        );
      }
      throw error;
    }
    await tx.query(`SET LOCAL lock_timeout = ${tableLockTimeoutMs}`);
    await tx.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await tx.query(
      `CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (
         id text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );

    const appliedResult = await tx.query<{ id: string }>(
      `SELECT id FROM ${schema}.schema_migrations`,
    );
    const alreadyAppliedIds = new Set<string>();
    for (const row of appliedResult.rows) {
      alreadyAppliedIds.add(row.id);
    }

    const appliedNowIds: string[] = [];
    for (const migration of migrations) {
      if (alreadyAppliedIds.has(migration.id)) {
        continue;
      }
      await tx.query(migration.sql);
      await tx.query(`INSERT INTO ${schema}.schema_migrations (id) VALUES ($1)`, [migration.id]);
      appliedNowIds.push(migration.id);
    }
    return appliedNowIds;
  });
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

/** Out-of-order or duplicate ids would apply migrations in a different order on each database. */
function assertStrictlyIncreasingIds(migrations: readonly Migration[]): void {
  for (let i = 1; i < migrations.length; i += 1) {
    const previousId = migrations[i - 1].id;
    const id = migrations[i].id;
    if (!(previousId < id)) {
      throw new Error(`Migration ids must be strictly increasing: "${previousId}" then "${id}"`);
    }
  }
}
