import { QUEUE, ROUTING_KEY } from '@window/contracts';
import { type Database, migrate } from '@window/database';
import { createInProcessDatabase } from '@window/database/testing';
import { FakeMessageBus } from '@window/messaging/testing';
import { ScanAnalysisConsumer } from '../src/analysis/scan-analysis.consumer.js';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';
import { MaliciousHashesService } from '../src/malicious-hashes/malicious-hashes.service.js';

const EICAR_MD5 = '44d88612fea8a8f36de82e1278abb02f';
const ADDED = 'ffffffffffffffffffffffffffffffff';
const CLEAN = 'a'.repeat(64);
const scan = {
  scanId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f',
  endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
};

describe('ScanAnalysisConsumer with the real hash list', () => {
  let db: Database;
  let bus: FakeMessageBus;
  let hashes: MaliciousHashesService;

  beforeEach(async () => {
    db = await createInProcessDatabase();
    await migrate(db, SCHEMA, MIGRATIONS);
    bus = new FakeMessageBus(QUEUE.HashAnalyzer);
    const config = { port: 0, databaseUrl: '', rabbitmqUrl: '', refreshIntervalMs: 3_600_000 };
    hashes = new MaliciousHashesService(db, config, bus.asBus());
    await hashes.onModuleInit();
    new ScanAnalysisConsumer(bus.asBus(), hashes).onModuleInit();
  });

  afterEach(async () => {
    hashes.onModuleDestroy();
    await db.close();
  });

  it('flags seeded and newly added hashes, and nothing else', async () => {
    await hashes.addMaliciousHash(ADDED);

    await bus.deliver(ROUTING_KEY.ScanPersisted, { ...scan, hashes: [EICAR_MD5, ADDED, CLEAN] });

    expect(bus.payloads(ROUTING_KEY.ScanAnalyzed)).toEqual([
      { ...scan, maliciousHashes: [EICAR_MD5, ADDED] },
    ]);
  });
});
