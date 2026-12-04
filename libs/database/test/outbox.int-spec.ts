import type { Database } from '../src/database.js';
import { migrate } from '../src/migrate.js';
import { enqueue, OutboxRelay, outboxMigration } from '../src/outbox.js';
import { createInProcessDatabase } from '../src/testing.js';

describe('outbox', () => {
  let db: Database;

  beforeEach(async () => {
    db = await createInProcessDatabase();
    await migrate(db, 'svc', [outboxMigration('svc')]);
  });

  afterEach(async () => {
    await db.close();
  });

  it('applies each migration once', async () => {
    await expect(migrate(db, 'svc', [outboxMigration('svc')])).resolves.toEqual([]);
  });

  it('publishes nothing from a rolled-back transaction', async () => {
    await expect(
      db.transaction(async (tx) => {
        await enqueue(tx, 'svc', 'scan.persisted', { scanId: 'a' });
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');

    const publish = vi.fn();
    await new OutboxRelay(db, 'svc', publish).drain();

    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes committed messages in order, once', async () => {
    await db.transaction(async (tx) => {
      await enqueue(
        tx,
        'svc',
        'scan.persisted',
        { scanId: 'a' },
        '00000000-0000-4000-8000-000000000001',
      );
      await enqueue(tx, 'svc', 'threats.detected', { scanId: 'a' });
    });
    const publish = vi.fn().mockResolvedValue(undefined);
    const relay = new OutboxRelay(db, 'svc', publish);

    await relay.drain();
    await relay.drain();

    expect(publish.mock.calls.map(([key]) => key)).toEqual(['scan.persisted', 'threats.detected']);
    expect(publish).toHaveBeenNthCalledWith(
      1,
      'scan.persisted',
      { scanId: 'a' },
      '00000000-0000-4000-8000-000000000001',
    );
  });

  it('publishes a batch in numeric id order across a digit boundary', async () => {
    await db.query(`SELECT setval('svc.outbox_id_seq', 97)`);
    await db.transaction(async (tx) => {
      for (const key of ['id98', 'id99', 'id100', 'id101']) {
        await enqueue(tx, 'svc', key, {});
      }
    });
    const publish = vi.fn().mockResolvedValue(undefined);

    await expect(new OutboxRelay(db, 'svc', publish).relayBatch()).resolves.toBe(4);

    expect(publish.mock.calls.map(([key]) => key)).toEqual(['id98', 'id99', 'id100', 'id101']);
  });

  it('claims through the unpublished-row index without sorting', async () => {
    await db.query(
      `INSERT INTO svc.outbox (message_id, routing_key, payload)
       SELECT gen_random_uuid(), 'k', '{}' FROM generate_series(1, 5000)`,
    );
    await db.query(`UPDATE svc.outbox SET published_at = now() WHERE id <= 4000`);
    await db.query('ANALYZE svc.outbox');
    const claims: string[] = [];
    const spied: Database = {
      ...db,
      transaction: (work) =>
        db.transaction((tx) =>
          work({
            query: (sql, params) => {
              if (sql.includes('SKIP LOCKED')) claims.push(sql);
              return tx.query(sql, params);
            },
          }),
        ),
    };
    await new OutboxRelay(spied, 'svc', vi.fn().mockResolvedValue(undefined)).relayBatch();

    const { rows } = await db.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN ${claims[0].replace('$1', '100')}`,
    );
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    expect(plan).toContain('outbox_unpublished_idx');
    expect(plan).not.toContain('Sort');
  });

  it('keeps what failed to publish and marks what succeeded', async () => {
    await db.transaction(async (tx) => {
      await enqueue(tx, 'svc', 'first', {});
      await enqueue(tx, 'svc', 'second', {});
      await enqueue(tx, 'svc', 'third', {});
    });
    const failing = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('broker down'))
      .mockResolvedValueOnce(undefined);

    await expect(new OutboxRelay(db, 'svc', failing).relayBatch()).rejects.toThrow('broker down');

    const retry = vi.fn().mockResolvedValue(undefined);
    await new OutboxRelay(db, 'svc', retry).drain();
    expect(retry.mock.calls.map(([key]) => key)).toEqual(['second']);
  });

  it('treats a publish that throws synchronously like any failed publish', async () => {
    await db.transaction(async (tx) => {
      await enqueue(tx, 'svc', 'first', {});
      await enqueue(tx, 'svc', 'second', {});
      await enqueue(tx, 'svc', 'third', {});
    });
    const throwing = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => {
        throw new Error('unserializable payload');
      })
      .mockResolvedValueOnce(undefined);

    await expect(new OutboxRelay(db, 'svc', throwing).relayBatch()).rejects.toThrow(
      'unserializable payload',
    );

    const retry = vi.fn().mockResolvedValue(undefined);
    await new OutboxRelay(db, 'svc', retry).drain();
    expect(retry.mock.calls.map(([key]) => key)).toEqual(['second']);
  });

  it('sends a whole batch before waiting for any confirm', async () => {
    await db.transaction(async (tx) => {
      await enqueue(tx, 'svc', 'first', {});
      await enqueue(tx, 'svc', 'second', {});
      await enqueue(tx, 'svc', 'third', {});
    });
    const confirms: Array<() => void> = [];
    const publishAwaitingConfirm = vi.fn(
      () => new Promise<void>((confirm) => confirms.push(confirm)),
    );

    const batch = new OutboxRelay(db, 'svc', publishAwaitingConfirm).relayBatch();
    await vi.waitFor(() => expect(publishAwaitingConfirm).toHaveBeenCalledTimes(3));
    confirms.forEach((confirm) => confirm());

    await expect(batch).resolves.toBe(3);
  });

  it('gives up on a publish that never settles, so the batch ends and its rows stay queued', async () => {
    await enqueue(db, 'svc', 'first', {});
    const neverSettles = vi.fn(() => new Promise<void>(() => undefined));

    await expect(
      new OutboxRelay(db, 'svc', neverSettles, { publishTimeoutMs: 20 }).relayBatch(),
    ).rejects.toThrow('not confirmed within 20 ms');

    const retry = vi.fn().mockResolvedValue(undefined);
    await new OutboxRelay(db, 'svc', retry).drain();
    expect(retry.mock.calls.map(([key]) => key)).toEqual(['first']);
  });

  it('purges every published row once the retention period is over, in chunks', async () => {
    for (let i = 0; i < 25; i += 1) {
      await enqueue(db, 'svc', 'scan.persisted', { n: i });
    }
    const query = vi.spyOn(db, 'query');
    // Chunks of 10 rows (10 x batchSize), so purging 25 rows takes three deletes.
    await new OutboxRelay(db, 'svc', vi.fn().mockResolvedValue(undefined), {
      batchSize: 1,
      retentionMs: 0,
    }).drain();

    const deletes = query.mock.calls.filter(([sql]) => sql.includes('DELETE FROM'));
    expect(deletes).toHaveLength(3);
    const remaining = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM svc.outbox',
    );
    expect(remaining.rows[0].count).toBe('0');
  });

  it('keeps published rows within the retention period', async () => {
    await enqueue(db, 'svc', 'scan.persisted', {});
    await new OutboxRelay(db, 'svc', vi.fn().mockResolvedValue(undefined)).drain();

    const remaining = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM svc.outbox',
    );
    expect(remaining.rows[0].count).toBe('1');
  });

  it.each([0, -1, 1.5])('refuses publishTimeoutMs %s', (publishTimeoutMs) => {
    expect(() => new OutboxRelay(db, 'svc', vi.fn(), { publishTimeoutMs })).toThrow(RangeError);
  });

  it('purges at most 10 chunks per pass, so publishing is not held up, and goes on next pass', async () => {
    await db.query(
      `INSERT INTO svc.outbox (message_id, routing_key, payload, published_at)
       SELECT gen_random_uuid(), 'scan.persisted', '{}', now() - interval '1 hour'
         FROM generate_series(1, 105)`,
    );
    const relay = new OutboxRelay(db, 'svc', vi.fn(), { batchSize: 1, retentionMs: 1 });
    const remaining = async () =>
      (await db.query<{ count: string }>('SELECT count(*)::text AS count FROM svc.outbox')).rows[0]
        .count;

    // Chunks of 10 rows (10 x batchSize): one pass deletes 100.
    await relay.drain();
    expect(await remaining()).toBe('5');

    await relay.drain();
    expect(await remaining()).toBe('0');
  });

  it('refuses a payload JSON cannot represent, naming the routing key', async () => {
    await expect(enqueue(db, 'svc', 'scan.persisted', undefined)).rejects.toThrow(
      new TypeError('Outbox payload for scan.persisted is not JSON-serializable'),
    );
  });
});

describe('migrate', () => {
  let db: Database;

  beforeEach(async () => {
    db = await createInProcessDatabase();
  });

  afterEach(async () => {
    await db.close();
  });

  it.each([
    ['out of order', ['002-b', '001-a']],
    ['duplicated', ['001-a', '001-a']],
  ])('refuses ids %s before applying anything', async (_case, ids) => {
    const migrations = ids.map((id) => ({ id, sql: 'SELECT 1' }));

    await expect(migrate(db, 'svc', migrations)).rejects.toThrow(
      `Migration ids must be strictly increasing: "${ids[0]}" then "${ids[1]}"`,
    );
  });
});
