import { NotFoundException } from '@nestjs/common';
import { QUEUE, ROUTING_KEY } from '@window/contracts';
import { type Database, migrate } from '@window/database';
import { createInProcessDatabase } from '@window/database/testing';
import type { MessageBus } from '@window/messaging';
import { FakeMessageBus } from '@window/messaging/testing';
import {
  MaliciousHashesService,
  RELOAD_BATCH_SIZE,
} from '../src/malicious-hashes/malicious-hashes.service.js';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';

const EICAR_MD5 = '44d88612fea8a8f36de82e1278abb02f';
const NEW_HASH = 'ffffffffffffffffffffffffffffffff';

describe('MaliciousHashesService', () => {
  let db: Database;
  let publish: ReturnType<typeof vi.fn>;
  let service: MaliciousHashesService;

  beforeEach(async () => {
    db = await createInProcessDatabase();
    await migrate(db, SCHEMA, MIGRATIONS);
    publish = vi.fn().mockResolvedValue(undefined);
    service = new MaliciousHashesService(
      db,
      { port: 0, databaseUrl: '', rabbitmqUrl: '', refreshIntervalMs: 60_000 },
      { publish } as unknown as MessageBus,
    );
    await service.reloadCache();
  });

  afterEach(async () => {
    await db.close();
  });

  it('matches seeded hashes regardless of case', () => {
    expect(service.filterMalicious([EICAR_MD5.toUpperCase(), NEW_HASH])).toEqual([
      EICAR_MD5.toUpperCase(),
    ]);
  });

  it('starts matching an added hash and tells the other instances', async () => {
    await service.addMaliciousHash(NEW_HASH.toUpperCase(), 'found in the wild');

    expect(service.filterMalicious([NEW_HASH])).toEqual([NEW_HASH]);
    expect(publish).toHaveBeenCalledWith(ROUTING_KEY.HashesUpdated, expect.any(Object));
  });

  it('stops matching a hash once it leaves the list', async () => {
    await expect(service.removeMaliciousHash(EICAR_MD5)).resolves.toBeUndefined();
    await expect(service.removeMaliciousHash(EICAR_MD5)).rejects.toBeInstanceOf(NotFoundException);

    expect(service.filterMalicious([EICAR_MD5])).toEqual([]);
  });

  it('removes a stored hash of a non-standard digest length', async () => {
    const legacy = 'a'.repeat(33);
    await db.query('INSERT INTO intel.malicious_hashes (hash) VALUES ($1)', [legacy]);

    await expect(service.removeMaliciousHash(legacy.toUpperCase())).resolves.toBeUndefined();
  });

  it('picks up a change made by another instance on reload', async () => {
    await db.query('INSERT INTO intel.malicious_hashes (hash) VALUES ($1)', [NEW_HASH]);
    expect(service.filterMalicious([NEW_HASH])).toEqual([]);

    await service.reloadCache();

    expect(service.filterMalicious([NEW_HASH])).toEqual([NEW_HASH]);
  });

  it('loads a list that spans several batches in full', async () => {
    await db.query(
      `INSERT INTO intel.malicious_hashes (hash) SELECT md5(i::text) FROM generate_series(1, $1) i`,
      [RELOAD_BATCH_SIZE * 2],
    );
    const { rows } = await db.query<{ hash: string }>('SELECT hash FROM intel.malicious_hashes');

    await service.reloadCache();

    expect(service.filterMalicious(rows.map(({ hash }) => hash))).toHaveLength(rows.length);
  });

  it('keeps an add and a remove made while a reload runs', async () => {
    const running = service.reloadCache();

    await Promise.all([
      running,
      service.addMaliciousHash(NEW_HASH),
      service.removeMaliciousHash(EICAR_MD5),
    ]);

    expect(service.filterMalicious([NEW_HASH, EICAR_MD5])).toEqual([NEW_HASH]);
  });

  it('pages the list with a total', async () => {
    const page = await service.listMaliciousHashes(1, 2);

    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(5);
  });

  it('gives the total even for a page past the end', async () => {
    const page = await service.listMaliciousHashes(10, 2);

    expect(page.items).toEqual([]);
    expect(page.total).toBe(5);
  });

  it('pages newest first, breaking ties by hash', async () => {
    await db.query(
      `INSERT INTO intel.malicious_hashes (hash, created_at) VALUES
         ($1, now() + interval '1 hour'), ($2, now() + interval '1 hour'), ($3, now() + interval '2 hours')`,
      ['b'.repeat(32), 'a'.repeat(32), 'c'.repeat(32)],
    );

    const pages = await Promise.all([1, 2, 3].map((page) => service.listMaliciousHashes(page, 3)));

    expect(pages.flatMap((page) => page.items.map((item) => item.hash))).toEqual([
      'c'.repeat(32),
      'a'.repeat(32),
      'b'.repeat(32),
      // The seed rows share one created_at.
      '0f9e8d7c6b5a49382716051f0e9d8c7b6a5948372615041f3e2d1c0b9a897867',
      '275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f',
      '3395856ce81f2b7382dee72602f798b642f14140',
      EICAR_MD5,
      'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
    ]);
    expect(pages.map((page) => page.total)).toEqual([8, 8, 8]);
  });

  it('indexes the list in page order, so a page reads only its own rows', async () => {
    const { rows } = await db.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'intel' AND tablename = 'malicious_hashes'`,
    );

    expect(rows.map((row) => row.indexdef)).toContainEqual(
      expect.stringContaining('(created_at DESC, hash)'),
    );
  });

  it('fills the cache on start and reloads it on every hashes.updated broadcast', async () => {
    const onBroadcast = vi.fn();
    const fresh = new MaliciousHashesService(
      db,
      { port: 0, databaseUrl: '', rabbitmqUrl: '', refreshIntervalMs: 60_000 },
      { onBroadcast } as unknown as MessageBus,
    );

    await fresh.onModuleInit();
    fresh.onModuleDestroy();

    expect(fresh.filterMalicious([EICAR_MD5])).toEqual([EICAR_MD5]);
    expect(onBroadcast).toHaveBeenCalledWith(ROUTING_KEY.HashesUpdated, expect.any(Function));
  });

  it('keeps working when the change broadcast fails', async () => {
    publish.mockRejectedValue(new Error('broker down'));

    await expect(service.addMaliciousHash(NEW_HASH)).resolves.toMatchObject({ hash: NEW_HASH });
  });

  it('answers a change without reading the whole list', async () => {
    const query = vi.spyOn(db, 'query');
    const transaction = vi.spyOn(db, 'transaction');

    await service.addMaliciousHash(NEW_HASH);
    await service.removeMaliciousHash(EICAR_MD5);

    expect(query).toHaveBeenCalledTimes(2);
    expect(transaction).not.toHaveBeenCalled();
    expect(service.filterMalicious([NEW_HASH, EICAR_MD5])).toEqual([NEW_HASH]);
  });

  /**
   * Holds the next read of the list once its snapshot has been read, before it is swapped in,
   * until `release` is called. PGlite has one connection, so the hold comes after the read's
   * transaction: changes made inside it would wait for it.
   */
  function holdNextRead() {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let read = false;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(async (work) => {
      const result = await transaction(work);
      read = true;
      await released;
      return result;
    });
    return { release, wasRead: () => read };
  }

  it('keeps changes that commit while a reload holds an older snapshot', async () => {
    const { release, wasRead } = holdNextRead();
    const reload = service.reloadCache();
    await vi.waitFor(() => expect(wasRead()).toBe(true));

    await service.addMaliciousHash(NEW_HASH);
    await service.removeMaliciousHash(EICAR_MD5);
    release();
    await reload;

    expect(service.filterMalicious([NEW_HASH, EICAR_MD5])).toEqual([NEW_HASH]);
  });

  it('keeps a hash added and removed while a reload holds a snapshot that has it', async () => {
    await service.addMaliciousHash(NEW_HASH);
    const { release, wasRead } = holdNextRead();
    const reload = service.reloadCache();
    await vi.waitFor(() => expect(wasRead()).toBe(true));

    await service.removeMaliciousHash(NEW_HASH);
    await service.addMaliciousHash(NEW_HASH);
    await service.removeMaliciousHash(NEW_HASH);
    release();
    await reload;

    expect(service.filterMalicious([NEW_HASH])).toEqual([]);
  });

  it('keeps the stored description when a hash is re-added without one', async () => {
    await service.addMaliciousHash(NEW_HASH, 'found in the wild');

    await expect(service.addMaliciousHash(NEW_HASH)).resolves.toMatchObject({
      description: 'found in the wild',
    });
    await expect(service.addMaliciousHash(NEW_HASH, '')).resolves.toMatchObject({
      description: 'found in the wild',
    });
    await expect(service.addMaliciousHash(NEW_HASH, 'dropper')).resolves.toMatchObject({
      description: 'dropper',
    });
  });

  it('reads the page and its total in one query', async () => {
    const query = vi.spyOn(db, 'query');

    const page = await service.listMaliciousHashes(1, 2);

    expect(query).toHaveBeenCalledTimes(1);
    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(5);
  });

  describe('two instances on one database', () => {
    let instances: MaliciousHashesService[];

    beforeEach(async () => {
      // Each instance has its own bus; a publish reaches every instance, like the broadcast exchange.
      const buses = [
        new FakeMessageBus(QUEUE.HashAnalyzer),
        new FakeMessageBus(QUEUE.HashAnalyzer),
      ];
      for (const bus of buses) {
        const record = bus.publish.bind(bus);
        vi.spyOn(bus, 'publish').mockImplementation(async (key, payload, options) => {
          await record(key, payload, options);
          await Promise.all(buses.map((each) => each.deliver(key, payload)));
        });
      }
      // The timed refresh is an hour away, so only the broadcast can update the other instance.
      const config = { port: 0, databaseUrl: '', rabbitmqUrl: '', refreshIntervalMs: 3_600_000 };
      instances = buses.map((bus) => new MaliciousHashesService(db, config, bus.asBus()));
      await Promise.all(instances.map((instance) => instance.onModuleInit()));
    });

    afterEach(() => {
      instances.forEach((instance) => instance.onModuleDestroy());
    });

    it('an added hash is matched by the other instance once the broadcast is delivered', async () => {
      const [first, second] = instances as [MaliciousHashesService, MaliciousHashesService];
      expect(second.filterMalicious([NEW_HASH])).toEqual([]);

      await first.addMaliciousHash(NEW_HASH);

      expect(second.filterMalicious([NEW_HASH])).toEqual([NEW_HASH]);
    });

    it('a removed hash stops matching on the other instance', async () => {
      const [first, second] = instances as [MaliciousHashesService, MaliciousHashesService];

      await second.removeMaliciousHash(EICAR_MD5);

      expect(first.filterMalicious([EICAR_MD5])).toEqual([]);
    });
  });
});
