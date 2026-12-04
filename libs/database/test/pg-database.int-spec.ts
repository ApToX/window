import { type Database, PgDatabase, type Queryable } from '../src/database.js';
import { migrate } from '../src/migrate.js';
import { createServerDatabase, POSTGRES_SERVER_URL } from '../src/testing.js';

const silent = { warn: () => undefined };

describe.skipIf(!POSTGRES_SERVER_URL)('PgDatabase and migrate on a real Postgres', () => {
  let db: Database;
  let drop: () => Promise<void>;

  beforeEach(async () => {
    ({ db, drop } = await createServerDatabase(POSTGRES_SERVER_URL!));
  });

  afterEach(async () => {
    await drop?.();
  });

  it('migrates once when instances start together', async () => {
    // Not idempotent and slow: a second run, or an overlapping one, would fail.
    const migrations = [{ id: '001-t', sql: 'SELECT pg_sleep(0.2); CREATE TABLE svc.t (id int)' }];

    const results = await Promise.all([
      migrate(db, 'svc', migrations),
      migrate(db, 'svc', migrations),
    ]);

    expect(results.sort()).toEqual([[], ['001-t']]);
  });

  it('runs migrations without the statement timeout, which an index build may outlast', async () => {
    const [{ name }] = (await db.query<{ name: string }>('SELECT current_database() AS name')).rows;
    const url = new URL(POSTGRES_SERVER_URL!);
    url.pathname = `/${name}`;
    const timedDb = new PgDatabase(url.toString(), { queryTimeoutMs: 100, logger: silent });
    const slow = [{ id: '001-slow', sql: 'SELECT pg_sleep(0.3); CREATE TABLE svc.t (id int)' }];
    try {
      await expect(migrate(timedDb, 'svc', slow)).resolves.toEqual(['001-slow']);
    } finally {
      await timedDb.close();
    }
  });

  it('gives up waiting for another instance that holds the migration lock', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const otherInstance = db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['migrate:svc']);
      locked();
      await held;
    });
    await isLocked;

    try {
      await expect(migrate(db, 'svc', [], { lockTimeoutMs: 50 })).rejects.toThrow(
        'Waited more than 50 ms for another instance to migrate schema svc',
      );
    } finally {
      release();
      await otherInstance;
    }
    await expect(migrate(db, 'svc', [], { lockTimeoutMs: 50 })).resolves.toEqual([]);
  });

  it('fails a migration stuck behind a table lock before every query on that table queues behind it', async () => {
    await db.query('CREATE SCHEMA svc; CREATE TABLE svc.t (id int)');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const runtimeQuery = db.transaction(async (tx) => {
      await tx.query('SELECT * FROM svc.t');
      locked();
      await held;
    });
    await isLocked;

    const alter = [{ id: '001-alter', sql: 'ALTER TABLE svc.t ADD COLUMN x int' }];
    try {
      await expect(migrate(db, 'svc', alter, { tableLockTimeoutMs: 50 })).rejects.toMatchObject({
        code: '55P03',
      });
    } finally {
      release();
      await runtimeQuery;
    }
    await expect(migrate(db, 'svc', alter, { tableLockTimeoutMs: 50 })).resolves.toEqual([
      '001-alter',
    ]);
  });

  it('rolls back a transaction whose work throws, and keeps the pool usable', async () => {
    await db.query('CREATE TABLE t (id int)');

    await expect(
      db.transaction(async (tx) => {
        await tx.query('INSERT INTO t VALUES (1)');
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');

    await expect(db.query('SELECT * FROM t')).resolves.toMatchObject({ rows: [] });
  });

  it('refuses a statement chained inside work that lands after COMMIT was sent', async () => {
    let chained!: Promise<unknown>;
    await db.transaction(async (tx) => {
      // Not awaited: its second query is issued while COMMIT is already queued.
      chained = tx.query('SELECT pg_sleep(0.1)').then(() => tx.query('SELECT 1'));
      // It rejects before the assertion below attaches; avoid an unhandled rejection.
      chained.catch(() => undefined);
    });

    await expect(chained).rejects.toThrow('transaction already ended');
  });

  it('refuses statements on a transaction that already ended', async () => {
    let leaked!: Queryable;
    await db.transaction(async (tx) => {
      leaked = tx;
    });

    // Its connection is back in the pool, maybe inside someone else's transaction.
    await expect(leaked.query('SELECT 1')).rejects.toThrow('transaction already ended');
  });
});

describe.skipIf(!POSTGRES_SERVER_URL)('PgDatabase query timeout', () => {
  it('cancels a query that runs too long, and the pool stays usable', async () => {
    const db = new PgDatabase(POSTGRES_SERVER_URL!, {
      maxConnections: 1,
      queryTimeoutMs: 200,
      logger: silent,
    });
    try {
      const startedAt = Date.now();
      await expect(db.query('SELECT pg_sleep(5)')).rejects.toMatchObject({ code: '57014' });
      expect(Date.now() - startedAt).toBeLessThan(2_000);

      await expect(db.transaction((tx) => tx.query('SELECT pg_sleep(5)'))).rejects.toMatchObject({
        code: '57014',
      });

      await expect(db.query('SELECT 1 AS one')).resolves.toMatchObject({ rows: [{ one: 1 }] });
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(!POSTGRES_SERVER_URL)('createServerDatabase', () => {
  it('drops the database even when closing its pool fails', async () => {
    const { db, drop } = await createServerDatabase(POSTGRES_SERVER_URL!);
    const [{ name }] = (await db.query<{ name: string }>('SELECT current_database() AS name')).rows;
    const close = db.close.bind(db);
    db.close = () => Promise.reject(new Error('close failed'));

    await expect(drop()).rejects.toThrow('close failed');
    await close();

    const admin = new PgDatabase(POSTGRES_SERVER_URL!, { maxConnections: 1, logger: silent });
    try {
      const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      expect(found.rowCount).toBe(0);
    } finally {
      await admin.close();
    }
  });
});
