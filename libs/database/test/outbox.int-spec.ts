import type { Database } from '../src/database.js';
import { migrate } from '../src/migrate.js';
import { enqueue, OutboxRelay, outboxMigration } from '../src/outbox.js';
import { createInProcessDatabase } from '../src/testing.js';

describe('outbox', () => {
  let db: Database;
  const routingKeysLeft = async () =>
    (
      await db.query<{ routing_key: string }>('SELECT routing_key FROM svc.outbox ORDER BY id')
    ).rows.map((row) => row.routing_key);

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

  it('deletes a row once its publish is confirmed', async () => {
    await enqueue(db, 'svc', 'scan.persisted', {});

    await expect(
      new OutboxRelay(db, 'svc', vi.fn().mockResolvedValue(undefined)).relayBatch(),
    ).resolves.toBe(1);

    expect(await routingKeysLeft()).toEqual([]);
  });

  it('keeps what failed to publish and deletes what succeeded', async () => {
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
    expect(await routingKeysLeft()).toEqual(['second']);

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
    expect(await routingKeysLeft()).toEqual(['first']);

    const retry = vi.fn().mockResolvedValue(undefined);
    await new OutboxRelay(db, 'svc', retry).drain();
    expect(retry.mock.calls.map(([key]) => key)).toEqual(['first']);
  });

  it('never publishes a row an earlier version marked as published, and purges it in chunks', async () => {
    await db.query(
      `INSERT INTO svc.outbox (message_id, routing_key, payload, published_at)
       SELECT gen_random_uuid(), 'scan.persisted', '{}', now() FROM generate_series(1, 25)`,
    );
    const publish = vi.fn().mockResolvedValue(undefined);
    const query = vi.spyOn(db, 'query');
    // Chunks of 10 rows (10 x batchSize), so purging 25 rows takes three deletes.
    await new OutboxRelay(db, 'svc', publish, { batchSize: 1 }).drain();

    expect(publish).not.toHaveBeenCalled();
    const deletes = query.mock.calls.filter(([sql]) => sql.includes('DELETE FROM'));
    expect(deletes).toHaveLength(3);
    expect(await routingKeysLeft()).toEqual([]);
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
    const relay = new OutboxRelay(db, 'svc', vi.fn(), { batchSize: 1 });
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
