import { type Database, PgDatabase } from '../src/database.js';
import { isDbUnavailable } from '../src/errors.js';
import { createServerDatabase, POSTGRES_SERVER_URL } from '../src/testing.js';

const silent = { warn: () => undefined };

describe.skipIf(!POSTGRES_SERVER_URL)('PgDatabase on a real Postgres', () => {
  let db: Database;
  let drop: () => Promise<void>;
  let admin: PgDatabase;

  beforeEach(async () => {
    ({ db, drop } = await createServerDatabase(POSTGRES_SERVER_URL!));
    admin = new PgDatabase(POSTGRES_SERVER_URL!, { maxConnections: 1, logger: silent });
  });

  afterEach(async () => {
    // Either may be missing when beforeEach failed; the database is dropped regardless.
    try {
      await admin?.close();
    } finally {
      await drop?.();
    }
  });

  it('survives the server dropping its idle connections (a Postgres restart), then reconnects', async () => {
    const [{ name }] = (await db.query<{ name: string }>('SELECT current_database() AS name')).rows;
    // The pool now holds an idle connection, which the server terminates.
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [
      name,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));

    await expect(db.query('SELECT 1 AS one')).resolves.toMatchObject({ rows: [{ one: 1 }] });
  });

  it('fails a transaction dropped between statements with an outage error, then reconnects', async () => {
    const transaction = db.transaction(async (tx) => {
      const [{ pid }] = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows;
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.query('SELECT 1');
    });

    // The server's own reason, not the bare "not queryable" of the next statement, so the message
    // bus retries it as an outage instead of using up an attempt.
    const error: unknown = await transaction.catch((rejection: unknown) => rejection);
    expect(error).toMatchObject({ code: '57P01' });
    expect(isDbUnavailable(error)).toBe(true);
    await expect(db.query('SELECT 1 AS one')).resolves.toMatchObject({ rows: [{ one: 1 }] });
  });

  it('classifies a server that is not listening as unavailable', async () => {
    const url = new URL(POSTGRES_SERVER_URL!);
    url.port = '1'; // nothing listens there
    const unreachable = new PgDatabase(url.toString(), { logger: silent });

    try {
      const error: unknown = await unreachable
        .query('SELECT 1')
        .catch((rejection: unknown) => rejection);

      expect(isDbUnavailable(error)).toBe(true);
    } finally {
      await unreachable.close();
    }
  });
});
