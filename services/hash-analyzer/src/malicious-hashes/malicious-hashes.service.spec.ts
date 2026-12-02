import type { Database } from '@window/database';
import type { MessageBus } from '@window/messaging';
import { MaliciousHashesService } from './malicious-hashes.service.js';

const ADDED = 'ffffffffffffffffffffffffffffffff';
const config = { port: 0, databaseUrl: '', rabbitmqUrl: '', refreshIntervalMs: 60_000 };

/** A database whose reads of the list stay pending until the test settles them, in any order. */
function fakeDatabase() {
  const reads: { resolve: (hashes: string[]) => void; reject: (error: Error) => void }[] = [];
  const query = vi.fn(
    () =>
      new Promise((resolve, reject) => {
        reads.push({
          resolve: (hashes) =>
            resolve({ rows: hashes.map((hash) => ({ hash })), rowCount: hashes.length }),
          reject,
        });
      }),
  );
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
