import { assertIdentifier, type Database } from './database.js';

export interface Migration {
  /** Sortable, never renamed once shipped, e.g. `001-endpoints`. */
  id: string;
  sql: string;
}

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
): Promise<string[]> {
  assertIdentifier(schema);

  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`migrate:${schema}`]);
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
