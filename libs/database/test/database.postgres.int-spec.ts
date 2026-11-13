import { type Database, PgDatabase } from '../src/database.js';
import { createPostgresTestDatabase, POSTGRES_TEST_URL } from '../src/testing.js';

describe.skipIf(!POSTGRES_TEST_URL)('PgDatabase on a real Postgres', () => {
  let db: Database;
  let drop: () => Promise<void>;

  beforeEach(async () => {
    ({ db, drop } = await createPostgresTestDatabase(POSTGRES_TEST_URL!));
  });

  afterEach(async () => {
    await drop();
  });

  it('survives the server dropping its idle connections (a Postgres restart), then reconnects', async () => {
    const [{ name }] = (await db.query<{ name: string }>('SELECT current_database() AS name')).rows;
    const admin = new PgDatabase(POSTGRES_TEST_URL!, 1);
    // The pool now holds an idle connection, which the server terminates.
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [
      name,
    ]);
    await admin.close();
    await new Promise((resolve) => setTimeout(resolve, 200));

    await expect(db.query('SELECT 1 AS one')).resolves.toMatchObject({ rows: [{ one: 1 }] });
  });

  it('fails a transaction whose connection is dropped between statements, then reconnects', async () => {
    const admin = new PgDatabase(POSTGRES_TEST_URL!, 1);

    const transaction = db.transaction(async (tx) => {
      const [{ pid }] = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows;
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.query('SELECT 1');
    });

    await expect(transaction).rejects.toThrow();
    await admin.close();
    await expect(db.query('SELECT 1 AS one')).resolves.toMatchObject({ rows: [{ one: 1 }] });
  });
});
