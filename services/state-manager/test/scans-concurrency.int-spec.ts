import { type Database, migrate } from '@window/database';
import { createServerDatabase, POSTGRES_SERVER_URL } from '@window/database/testing';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';
import { ScansService } from '../src/scans/scans.service.js';
import { ENDPOINT, scanEvent } from './fixtures.js';

describe.skipIf(!POSTGRES_SERVER_URL)('ScansService on a real Postgres', () => {
  let db: Database;
  let drop: () => Promise<void>;
  let scans: ScansService;

  beforeEach(async () => {
    ({ db, drop } = await createServerDatabase(POSTGRES_SERVER_URL!));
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
    return rows[0];
  }

  /** Resolves once `count` sessions of this database are blocked waiting for a lock. */
  async function waitForLockWaiters(count: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await db.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if ((rows[0]?.waiting ?? 0) >= count) {
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(`Fewer than ${count} sessions waited for the lock within 10 s`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('records a redelivered scan once when both copies are handled at the same time', async () => {
    const scan = scanEvent();

    const stored = await Promise.all(Array.from({ length: 5 }, () => scans.recordScan(scan)));

    expect(stored.filter(Boolean)).toHaveLength(1);
    const { rows } = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM state.outbox',
    );
    expect(rows[0]?.count).toBe(1);
  });

  it('keeps the newest report as the last scan when an older one waits behind it', async () => {
    await scans.recordScan(scanEvent({ receivedAt: '2026-11-02T10:00:00.000Z' }));
    const newer = scanEvent({ receivedAt: '2026-11-02T10:02:00.000Z' });
    const older = scanEvent({ receivedAt: '2026-11-02T10:01:00.000Z' });

    // Hold the endpoint row so both reports queue on it: the newer first, then the older. Each
    // step waits until Postgres shows the report blocked on the lock, so the order is certain.
    let openGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    let rowLocked = (): void => undefined;
    const held = new Promise<void>((resolve) => (rowLocked = resolve));
    const locked = db.transaction(async (tx) => {
      await tx.query('SELECT 1 FROM state.endpoints WHERE uuid = $1 FOR UPDATE', [ENDPOINT]);
      rowLocked();
      await gate;
    });
    try {
      await Promise.race([held, locked]); // fails at once if the lock was never taken
      const recordNewer = scans.recordScan(newer);
      await waitForLockWaiters(1);
      const recordOlder = scans.recordScan(older);
      await waitForLockWaiters(2);
      openGate();
      await Promise.all([locked, recordNewer, recordOlder]);
    } finally {
      openGate(); // never leave the row locked, even when a step above failed
    }

    expect(await endpointRow()).toEqual({
      last_scan_id: newer.scanId,
      last_seen_at: new Date(newer.receivedAt),
    });
  });

  it('keeps a requested scan closed when its request waited behind the report answering it', async () => {
    await scans.recordScan(scanEvent());
    const COMMAND = 'c0000000-0000-4000-8000-000000000001';
    const answer = scanEvent({ commandId: COMMAND, receivedAt: '2026-11-02T10:02:00.000Z' });

    // The report takes the endpoint row first; the request starts (and takes its snapshot) while
    // the report is not committed yet, then waits on the row.
    let openGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    let rowLocked = (): void => undefined;
    const held = new Promise<void>((resolve) => (rowLocked = resolve));
    const locked = db.transaction(async (tx) => {
      await tx.query('SELECT 1 FROM state.endpoints WHERE uuid = $1 FOR UPDATE', [ENDPOINT]);
      rowLocked();
      await gate;
    });
    try {
      await Promise.race([held, locked]);
      const recordAnswer = scans.recordScan(answer);
      await waitForLockWaiters(1);
      const recordRequest = scans.recordScanRequest({
        commandId: COMMAND,
        endpointUuid: ENDPOINT,
        requestedAt: '2026-11-02T10:01:00.000Z',
      });
      await waitForLockWaiters(2);
      openGate();
      await Promise.all([locked, recordAnswer, recordRequest]);
    } finally {
      openGate();
    }

    const { rows } = await db.query<{ scan_command_id: string | null }>(
      'SELECT scan_command_id FROM state.endpoints WHERE uuid = $1',
      [ENDPOINT],
    );
    expect(rows[0]?.scan_command_id).toBeNull();
  });

  it('stores one scan when two endpoints send the same scan id at the same time', async () => {
    const first = scanEvent();
    const second = { ...first, endpointUuid: '99999999-9999-4999-8999-999999999999' };

    // With scan ownership checks the loser is parked (rejects); without them it is a duplicate.
    const results = await Promise.allSettled([scans.recordScan(first), scans.recordScan(second)]);

    expect(results.filter((r) => r.status === 'fulfilled' && r.value === true)).toHaveLength(1);
    const { rows } = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM state.scans',
    );
    expect(rows[0]?.count).toBe(1);
    expect(await db.query('SELECT 1 FROM state.outbox')).toMatchObject({ rowCount: 1 });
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
