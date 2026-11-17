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
});
