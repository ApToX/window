import type { Database } from '../src/database.js';
import { migrate } from '../src/migrate.js';
import { enqueue, OutboxRelay, outboxMigration } from '../src/outbox.js';
import { createServerDatabase, POSTGRES_SERVER_URL } from '../src/testing.js';

const ROWS = 300;

describe.skipIf(!POSTGRES_SERVER_URL)('outbox on a real Postgres', () => {
  let db: Database;
  let drop: () => Promise<void>;

  beforeEach(async () => {
    ({ db, drop } = await createServerDatabase(POSTGRES_SERVER_URL!));
    await migrate(db, 'svc', [outboxMigration('svc')]);
    for (let i = 0; i < ROWS; i += 1) {
      await enqueue(db, 'svc', 'scan.persisted', { n: i });
    }
  });

  afterEach(async () => {
    await drop();
  });

  it('several relays draining one outbox side by side publish each row exactly once', async () => {
    const published: number[] = [];
    const publishedBy = [0, 0, 0];
    const relays = publishedBy.map(
      (_, index) =>
        new OutboxRelay(
          db,
          'svc',
          async (_key, payload) => {
            // Slow enough that the relays' batches overlap.
            await new Promise((resolve) => setTimeout(resolve, 1));
            published.push((payload as { n: number }).n);
            publishedBy[index]! += 1;
          },
          { batchSize: 10 },
        ),
    );

    await Promise.all(relays.map((relay) => relay.drain()));

    expect(published).toHaveLength(ROWS);
    expect(new Set(published).size).toBe(ROWS);
    expect((await db.query('SELECT 1 FROM svc.outbox')).rowCount).toBe(0);
    // SKIP LOCKED let the relays share the work instead of queueing behind one another.
    expect(publishedBy.filter((count) => count > 0).length).toBeGreaterThan(1);
  });
});
