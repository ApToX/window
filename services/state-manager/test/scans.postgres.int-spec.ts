import { type Database, migrate } from '@window/database';
import { createPostgresTestDatabase, POSTGRES_TEST_URL } from '@window/database/testing';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';
import { ScansService } from '../src/scans/scans.service.js';
import { ENDPOINT, scanEvent } from './fixtures.js';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!POSTGRES_TEST_URL)('ScansService on a real Postgres', () => {
  let db: Database;
  let drop: () => Promise<void>;
  let scans: ScansService;

  beforeEach(async () => {
    ({ db, drop } = await createPostgresTestDatabase(POSTGRES_TEST_URL!));
    await migrate(db, SCHEMA, MIGRATIONS);
    scans = new ScansService(db);
  });

  afterEach(async () => {
    await drop();
  });

  async function endpointRow() {
    const { rows } = await db.query<{ last_scan_id: string; last_seen_at: Date }>(
      'SELECT last_scan_id, last_seen_at FROM state.endpoints WHERE uuid = $1',
      [ENDPOINT],
    );
    return rows[0]!;
  }

  it('records a redelivered scan once when both copies are handled at the same time', async () => {
    const scan = scanEvent();

    const stored = await Promise.all(Array.from({ length: 5 }, () => scans.recordScan(scan)));

    expect(stored.filter(Boolean)).toHaveLength(1);
    const { rows } = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM state.outbox',
    );
    expect(rows[0]!.count).toBe(1);
  });

  it('keeps the newest report as the last scan when an older one waits behind it', async () => {
    await scans.recordScan(scanEvent({ receivedAt: '2026-11-02T10:00:00.000Z' }));
    const newer = scanEvent({ receivedAt: '2026-11-02T10:02:00.000Z' });
    const older = scanEvent({ receivedAt: '2026-11-02T10:01:00.000Z' });

    // Hold the endpoint row so both reports queue on it: the newer first, then the older.
    let release!: () => void;
    const locked = db.transaction(async (tx) => {
      await tx.query('SELECT 1 FROM state.endpoints WHERE uuid = $1 FOR UPDATE', [ENDPOINT]);
      await new Promise<void>((resolve) => (release = resolve));
    });
    await pause(50);
    const recordNewer = scans.recordScan(newer);
    await pause(100);
    const recordOlder = scans.recordScan(older);
    await pause(100);
    release();
    await Promise.all([locked, recordNewer, recordOlder]);

    expect(await endpointRow()).toEqual({
      last_scan_id: newer.scanId,
      last_seen_at: new Date(newer.receivedAt),
    });
  });

  it('ends with the newest of many reports racing for one endpoint', async () => {
    const reports = Array.from({ length: 20 }, (_, i) =>
      scanEvent({ receivedAt: new Date(Date.UTC(2026, 10, 2, 10, i)).toISOString() }),
    ).sort(() => Math.random() - 0.5);

    await Promise.all(reports.map((report) => scans.recordScan(report)));

    const newest = reports.reduce((a, b) => (a.receivedAt > b.receivedAt ? a : b));
    expect(await endpointRow()).toEqual({
      last_scan_id: newest.scanId,
      last_seen_at: new Date(newest.receivedAt),
    });
  });
});
