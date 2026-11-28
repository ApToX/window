import { ROUTING_KEY } from '@window/contracts';
import type { Database } from '@window/database';
import type { MessageBus } from '@window/messaging';
import { MaliciousHashesService } from './malicious-hashes.service.js';

const ADDED = 'ffffffffffffffffffffffffffffffff';
const config = { port: 0, databaseUrl: '', rabbitmqUrl: '', refreshIntervalMs: 60_000 };

/**
 * A database whose reads of the list stay pending until the test settles them, in any order.
 * Inserts and deletes commit at once.
 */
function fakeDatabase() {
  const reads: { resolve: (hashes: string[]) => void; reject: (error: Error) => void }[] = [];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (!sql.startsWith('SELECT hash')) {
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
  return { db: { query } as unknown as Database, query, reads };
}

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
    fake.reads[0].resolve([]);
    await vi.waitFor(() => expect(fake.reads).toHaveLength(2));
    fake.reads[1].resolve([ADDED]);
    await Promise.all([timerRefresh, afterAdd]);

    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
  });

  it('resolves a caller only after a read that started after its call', async () => {
    const first = service.reloadCache();
    let secondDone = false;
    const second = service.reloadCache().then(() => (secondDone = true));

    fake.reads[0].resolve([]);
    await first;
    await vi.waitFor(() => expect(fake.reads).toHaveLength(2));
    expect(secondDone).toBe(false);

    fake.reads[1].resolve([ADDED]);
    await second;
    expect(secondDone).toBe(true);
  });

  it('serves a burst of reload requests with one queued read', async () => {
    const first = service.reloadCache();
    const burst = Array.from({ length: 5 }, () => service.reloadCache());

    fake.reads[0].resolve([]);
    await vi.waitFor(() => expect(fake.reads).toHaveLength(2));
    fake.reads[1].resolve([ADDED]);
    await Promise.all([first, ...burst]);

    expect(fake.query).toHaveBeenCalledTimes(2);
    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);

    // Once idle, the next call starts a read of its own straight away.
    void service.reloadCache();
    expect(fake.query).toHaveBeenCalledTimes(3);
  });

  it('still runs the queued read when the running one fails', async () => {
    const first = service.reloadCache();
    const second = service.reloadCache();

    fake.reads[0].reject(new Error('connection reset'));
    await expect(first).rejects.toThrow('connection reset');

    await vi.waitFor(() => expect(fake.reads).toHaveLength(2));
    fake.reads[1].resolve([ADDED]);
    await expect(second).resolves.toBeUndefined();
    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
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

  const reads = () => fake.query.mock.calls.filter(([sql]) => sql.startsWith('SELECT hash'));

  it('answers an add once it commits, without reading the list, and broadcasts it', async () => {
    await service.addMaliciousHash(ADDED.toUpperCase());

    expect(reads()).toHaveLength(0);
    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
    expect(publish).toHaveBeenCalledWith(ROUTING_KEY.HashesUpdated, expect.any(Object));
  });

  it('answers a change while a read of the list is still running', async () => {
    const reload = service.reloadCache();

    await service.addMaliciousHash(ADDED);
    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);

    fake.reads[0].resolve([]);
    await reload;
  });

  it('keeps an add that committed while a read ran, when that read misses it', async () => {
    const reload = service.reloadCache();
    await service.addMaliciousHash(ADDED);

    fake.reads[0].resolve([]);
    await reload;

    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
  });

  it('keeps a delete that committed while a read ran, when that read still has the hash', async () => {
    const initial = service.reloadCache();
    fake.reads[0].resolve([ADDED]);
    await initial;

    const reload = service.reloadCache();
    await service.removeMaliciousHash(ADDED);
    expect(service.filterMalicious([ADDED])).toEqual([]);

    fake.reads[1].resolve([ADDED]);
    await reload;

    expect(service.filterMalicious([ADDED])).toEqual([]);
  });

  it('applies an add then a delete during one read in the order they committed', async () => {
    const reload = service.reloadCache();
    await service.addMaliciousHash(ADDED);
    await service.removeMaliciousHash(ADDED);

    // Its snapshot was taken between the two commits.
    fake.reads[0].resolve([ADDED]);
    await reload;

    expect(service.filterMalicious([ADDED])).toEqual([]);
  });

  it('keeps the changes made during a read that fails', async () => {
    const reload = service.reloadCache();
    await service.addMaliciousHash(ADDED);

    fake.reads[0].reject(new Error('connection reset'));
    await expect(reload).rejects.toThrow('connection reset');

    expect(service.filterMalicious([ADDED])).toEqual([ADDED]);
  });

  it('lets a read that started after a change decide, so another instance can undo it', async () => {
    await service.addMaliciousHash(ADDED);

    // Another instance deleted the hash after this add committed.
    const reload = service.reloadCache();
    fake.reads[0].resolve([]);
    await reload;

    expect(service.filterMalicious([ADDED])).toEqual([]);
  });
});
