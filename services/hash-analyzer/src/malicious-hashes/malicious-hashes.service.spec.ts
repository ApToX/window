import { ROUTING_KEY } from '@window/contracts';
import type { Database } from '@window/database';
import type { MessageBus } from '@window/messaging';
import { MaliciousHashesService, RELOAD_BATCH_SIZE } from './malicious-hashes.service.js';

const ADDED = 'ffffffffffffffffffffffffffffffff';
const config = { port: 0, databaseUrl: '', rabbitmqUrl: '', refreshIntervalMs: 60_000 };

/**
 * A database whose batches of the list stay pending until the test settles them, in any order.
 * Each reload is one `transaction`; a batch shorter than `RELOAD_BATCH_SIZE` ends it. Inserts and
 * deletes commit at once.
 */
function fakeDatabase() {
  const reads: { resolve: (hashes: string[]) => void; reject: (error: Error) => void }[] = [];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.startsWith('DECLARE')) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (!sql.startsWith('FETCH')) {
      const row = { hash: params[0], description: null, created_at: new Date() };
      return Promise.resolve({ rows: [row], rowCount: 1 });
    }
    return new Promise((resolve, reject) => {
      reads.push({
        resolve: (hashes) =>
          resolve({ rows: hashes.map((hash) => ({ hash })), rowCount: hashes.length }),
        reject,
      });
    });
  });
  const transaction = vi.fn((work: (tx: { query: typeof query }) => Promise<unknown>) =>
    work({ query }),
  );
  /** Waits until the reload has asked for batch `index`. */
  const read = async (index: number) => {
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(index));
    return reads[index];
  };
  return { db: { query, transaction } as unknown as Database, transaction, reads, read };
}

const fullBatch = Array.from({ length: RELOAD_BATCH_SIZE }, (_, index) =>
  index.toString(16).padStart(32, '0'),
);

describe('MaliciousHashesService.reloadCache', () => {
  let fake: ReturnType<typeof fakeDatabase>;
  let service: MaliciousHashesService;

  beforeEach(() => {
    fake = fakeDatabase();
    service = new MaliciousHashesService(fake.db, config, {} as MessageBus);
  });

  it('never lets an older snapshot overwrite a newer one', async () => {
    const timerRefresh = service.reloadCache(); // its read started before the hash was added
    const afterAdd = service.reloadCache(); // called once the add has committed

    // Finish the newer read first, if it is already running, and the older one last: the
    // order in which overlapping reads used to leave the list without the added hash.
    fake.reads[1]?.resolve([ADDED]);
    (await fake.read(0)).resolve([]);
    (await fake.read(1)).resolve([ADDED]);
    await Promise.all([timerRefresh, afterAdd]);

    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
  });

  it('resolves a caller only after a read that started after its call', async () => {
    const first = service.reloadCache();
    let secondDone = false;
    const second = service.reloadCache().then(() => (secondDone = true));

    (await fake.read(0)).resolve([]);
    await first;
    expect(secondDone).toBe(false);

    (await fake.read(1)).resolve([ADDED]);
    await second;
    expect(secondDone).toBe(true);
  });

  it('serves a burst of reload requests with one queued read', async () => {
    const first = service.reloadCache();
    const burst = Array.from({ length: 5 }, () => service.reloadCache());

    (await fake.read(0)).resolve([]);
    (await fake.read(1)).resolve([ADDED]);
    await Promise.all([first, ...burst]);

    expect(fake.transaction).toHaveBeenCalledTimes(2);
    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);

    // Once idle, the next call starts a read of its own straight away.
    void service.reloadCache();
    expect(fake.transaction).toHaveBeenCalledTimes(3);
  });

  it('still runs the queued read when the running one fails', async () => {
    const first = service.reloadCache();
    const second = service.reloadCache();

    (await fake.read(0)).reject(new Error('connection reset'));
    await expect(first).rejects.toThrow('connection reset');
    (await fake.read(1)).resolve([ADDED]);
    await expect(second).resolves.toBeUndefined();
    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
  });

  it('holds every batch of the list once the reload finishes', async () => {
    const reload = service.reloadCache();

    (await fake.read(0)).resolve(fullBatch);
    (await fake.read(1)).resolve([ADDED]);
    await reload;

    expect(service.filterMalicious([fullBatch[0], fullBatch.at(-1)!, ADDED])).toEqual([
      fullBatch[0],
      fullBatch.at(-1),
      ADDED,
    ]);
  });

  it('serves the previous list until the last batch is read', async () => {
    const initial = service.reloadCache();
    (await fake.read(0)).resolve([ADDED]);
    await initial;

    const reload = service.reloadCache();
    (await fake.read(1)).resolve(fullBatch);
    const lastBatch = await fake.read(2); // asked for once the first batch is added
    expect(service.filterMalicious([ADDED, fullBatch[0]])).toEqual([ADDED]);

    lastBatch.resolve([]);
    await reload;
    expect(service.filterMalicious([ADDED, fullBatch[0]])).toEqual([fullBatch[0]]);
  });

  it('keeps the previous list when a reload fails part way', async () => {
    const initial = service.reloadCache();
    (await fake.read(0)).resolve([ADDED]);
    await initial;

    const reload = service.reloadCache();
    (await fake.read(1)).resolve(fullBatch);
    (await fake.read(2)).reject(new Error('connection reset'));

    await expect(reload).rejects.toThrow('connection reset');
    expect(service.filterMalicious([ADDED, fullBatch[0]])).toEqual([ADDED]);
  });
});

describe('MaliciousHashesService changes on this instance', () => {
  let fake: ReturnType<typeof fakeDatabase>;
  let publish: ReturnType<typeof vi.fn>;
  let service: MaliciousHashesService;

  beforeEach(() => {
    fake = fakeDatabase();
    publish = vi.fn().mockResolvedValue(undefined);
    service = new MaliciousHashesService(fake.db, config, { publish } as unknown as MessageBus);
  });

  it('answers an add once it commits, without reading the list, and broadcasts it', async () => {
    await service.addMaliciousHash(ADDED.toUpperCase());

    expect(fake.transaction).not.toHaveBeenCalled();
    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
    expect(publish).toHaveBeenCalledWith(ROUTING_KEY.HashesUpdated, expect.any(Object));
  });

  it('answers a change while a read of the list is still running', async () => {
    const reload = service.reloadCache();

    await service.addMaliciousHash(ADDED);
    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);

    (await fake.read(0)).resolve([]);
    await reload;
  });

  it('keeps an add that committed while a read ran, when that read misses it', async () => {
    const reload = service.reloadCache();
    await service.addMaliciousHash(ADDED);

    (await fake.read(0)).resolve([]);
    await reload;

    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
  });

  it('keeps a delete that committed while a read ran, when that read still has the hash', async () => {
    const initial = service.reloadCache();
    (await fake.read(0)).resolve([ADDED]);
    await initial;

    const reload = service.reloadCache();
    await service.removeMaliciousHash(ADDED);
    expect(service.filterMalicious([ADDED])).toEqual([]);

    (await fake.read(1)).resolve([ADDED]);
    await reload;

    expect(service.filterMalicious([ADDED])).toEqual([]);
  });

  it('applies an add then a delete during one read in the order they committed', async () => {
    const reload = service.reloadCache();
    await service.addMaliciousHash(ADDED);
    await service.removeMaliciousHash(ADDED);

    // Its snapshot was taken between the two commits.
    (await fake.read(0)).resolve([ADDED]);
    await reload;

    expect(service.filterMalicious([ADDED])).toEqual([]);
  });

  it('keeps the changes made during a read that fails', async () => {
    const reload = service.reloadCache();
    await service.addMaliciousHash(ADDED);

    (await fake.read(0)).reject(new Error('connection reset'));
    await expect(reload).rejects.toThrow('connection reset');

    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
  });

  it('lets a read that started after a change decide, so another instance can undo it', async () => {
    await service.addMaliciousHash(ADDED);

    // Another instance deleted the hash after this add committed.
    const reload = service.reloadCache();
    (await fake.read(0)).resolve([]);
    await reload;

    expect(service.filterMalicious([ADDED])).toEqual([]);
  });

  it('keeps changes that committed while a batched read was part way through the list', async () => {
    const reload = service.reloadCache();
    (await fake.read(0)).resolve(fullBatch);
    const lastBatch = await fake.read(1);

    await service.addMaliciousHash(ADDED);
    await service.removeMaliciousHash(fullBatch[0]);

    // The cursor's snapshot predates both changes.
    lastBatch.resolve([]);
    await reload;

    expect(service.filterMalicious([ADDED, fullBatch[0], fullBatch[1]])).toEqual([
      ADDED,
      fullBatch[1],
    ]);
  });
});
