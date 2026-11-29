import type { Database, Queryable, QueryResult } from './database.js';
import { OutboxRelay } from './outbox.js';

function fakeDatabase(rowsPerBatch: number) {
  let batches = 0;
  const tx: Queryable = {
    query: async <T>(sql: string) =>
      ({
        rows: sql.trimStart().startsWith('SELECT')
          ? Array.from({ length: rowsPerBatch }, (_, i) => ({
              id: String(i),
              message_id: String(i),
              routing_key: 'k',
              payload: {},
            }))
          : [],
      }) as unknown as QueryResult<T>,
  };
  const db = {
    query: tx.query,
    transaction: async <T>(work: (tx: Queryable) => Promise<T>) => {
      batches++;
      await new Promise(setImmediate); // a real round trip; lets timers run between batches
      return work(tx);
    },
    close: async () => undefined,
  } as unknown as Database;
  return { db, batches: () => batches };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('OutboxRelay.stop', () => {
  it('runs no pass after it resolves, even if a pass was requested or a nudge comes later', async () => {
    const { db, batches } = fakeDatabase(0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const relay = new OutboxRelay(db, 'svc', async () => undefined);
    // Hold the first pass open until stop() was called.
    const originalDrain = relay.drain.bind(relay);
    relay.drain = async () => {
      await gate;
      await originalDrain();
    };

    relay.nudge();
    relay.nudge(); // requests a follow-up pass
    const stopped = relay.stop();
    release();
    await stopped;
    const batchesAtStop = batches();
    expect(batchesAtStop).toBe(1); // the requested follow-up pass did not run

    relay.nudge();
    await tick();
    expect(batches()).toBe(batchesAtStop);
  });

  it('ends drain() after the current batch under steady inflow', async () => {
    const { db, batches } = fakeDatabase(1);
    const relay = new OutboxRelay(db, 'svc', async () => undefined, { batchSize: 1 });

    relay.nudge();
    await relay.stop();
    await tick();
    expect(batches()).toBe(1);
  }, 2_000);

  it('resolves only once the batch in flight was confirmed', async () => {
    const { db } = fakeDatabase(1);
    let confirm!: () => void;
    const confirmed = new Promise<void>((resolve) => (confirm = resolve));
    const relay = new OutboxRelay(db, 'svc', () => confirmed, { batchSize: 1 });

    relay.nudge();
    let stopped = false;
    const stopping = relay.stop().then(() => (stopped = true));
    await tick();
    expect(stopped).toBe(false);

    confirm();
    await stopping;
  });

  it('resolves after a pass that failed, and runs no pass after it', async () => {
    const { db, batches } = fakeDatabase(1);
    const warn = vi.fn();
    const publish = async () => {
      throw new Error('broker down');
    };
    const relay = new OutboxRelay(db, 'svc', publish, { logger: { warn } });

    relay.nudge();
    relay.nudge();
    await relay.stop();
    await tick();

    expect(warn).toHaveBeenCalledWith('Outbox relay failed: Error: broker down');
    expect(batches()).toBe(1);
  });

  it('relays again after start() following stop()', async () => {
    const { db, batches } = fakeDatabase(0);
    const relay = new OutboxRelay(db, 'svc', async () => undefined);
    await relay.stop();

    relay.start();
    relay.nudge();
    await relay.stop();
    expect(batches()).toBe(1);
  });
});
