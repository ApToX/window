import {
  CommunicationType,
  EliminationStatus,
  type FinalEliminationStatus,
  ROUTING_KEY,
} from '@window/contracts';
import { type Database, migrate } from '@window/database';
import { createInProcessDatabase } from '@window/database/testing';
import { NonRetryableError } from '@window/messaging';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';
import { ScansService } from '../src/scans/scans.service.js';
import { BENIGN, ENDPOINT, MALWARE, migratedDatabase, outbox, scanEvent } from './fixtures.js';

const OTHER_ENDPOINT = '1c4e3e5f-4d2b-4b9f-8a21-2e3c4d5e6f70';
const LATER = '2026-11-02T10:10:00.000Z';

describe('ScansService', () => {
  let db: Database;
  let scans: ScansService;

  beforeEach(async () => {
    db = await migratedDatabase();
    scans = new ScansService(db);
  });

  afterEach(async () => {
    await db.close();
  });

  async function endpointRow() {
    const { rows } = await db.query<{
      last_seen_at: Date;
      last_communication_type: string;
      last_scan_id: string;
    }>('SELECT last_seen_at, last_communication_type, last_scan_id FROM state.endpoints');
    return rows[0];
  }

  it('creates the endpoint on its first report and queues the hashes for analysis', async () => {
    const scan = scanEvent({ hashes: [MALWARE.toUpperCase(), BENIGN, BENIGN] });

    await expect(scans.recordScan(scan)).resolves.toBe(true);

    expect((await endpointRow()).last_scan_id).toBe(scan.scanId);
    expect(await outbox(db)).toEqual([
      {
        routing_key: ROUTING_KEY.ScanPersisted,
        payload: { scanId: scan.scanId, endpointUuid: ENDPOINT, hashes: [MALWARE, BENIGN] },
      },
    ]);
  });

  it('ignores a redelivered scan', async () => {
    const scan = scanEvent();
    await scans.recordScan(scan);
    const newer = scanEvent({ receivedAt: LATER });
    await scans.recordScan(newer);

    await expect(scans.recordScan(scan)).resolves.toBe(false);
    expect(await outbox(db)).toHaveLength(2);
    expect((await endpointRow()).last_scan_id).toBe(newer.scanId);
  });

  it("parks a report reusing another endpoint's scan id and keeps its own last scan", async () => {
    const otherScan = scanEvent({ endpointUuid: OTHER_ENDPOINT });
    await scans.recordScan(otherScan);
    const reusedScan = scanEvent();
    await scans.recordScan(reusedScan);

    await expect(
      scans.recordScan({ ...reusedScan, endpointUuid: OTHER_ENDPOINT, receivedAt: LATER }),
    ).rejects.toBeInstanceOf(NonRetryableError);

    const { rows } = await db.query<{ last_scan_id: string; last_seen_at: Date }>(
      'SELECT last_scan_id, last_seen_at FROM state.endpoints WHERE uuid = $1',
      [OTHER_ENDPOINT],
    );
    expect(rows[0]).toEqual({
      last_scan_id: otherScan.scanId,
      last_seen_at: new Date(otherScan.receivedAt),
    });
    expect(await outbox(db)).toHaveLength(2);
  });

  it('creates an endpoint whose first report came over TCP', async () => {
    await expect(
      scans.recordScan(scanEvent({ communicationType: CommunicationType.Tcp })),
    ).resolves.toBe(true);

    expect((await endpointRow()).last_communication_type).toBe(CommunicationType.Tcp);
  });

  it('records the channel of the latest report', async () => {
    await scans.recordScan(scanEvent());
    await scans.recordScan(
      scanEvent({ communicationType: CommunicationType.Tcp, receivedAt: '2026-11-02T10:05:00Z' }),
    );

    expect((await endpointRow()).last_communication_type).toBe(CommunicationType.Tcp);
  });

  it('does not move last seen backwards when an older report arrives late', async () => {
    const newer = scanEvent({ receivedAt: '2026-11-02T11:00:00.000Z' });
    await scans.recordScan(newer);
    await scans.recordScan(scanEvent({ receivedAt: '2026-11-02T10:00:00.000Z' }));

    const row = await endpointRow();
    expect(new Date(row.last_seen_at).toISOString()).toBe(newer.receivedAt);
    expect(row.last_scan_id).toBe(newer.scanId);
  });

  it('marks a scan without hashes as analysed and publishes nothing', async () => {
    await scans.recordScan(scanEvent({ hashes: [] }));

    expect(await outbox(db)).toEqual([]);
  });

  it('stores threats and asks for termination once, even when verdicts are redelivered', async () => {
    const scan = scanEvent();
    await scans.recordScan(scan);
    const verdicts = { scanId: scan.scanId, endpointUuid: ENDPOINT, maliciousHashes: [MALWARE] };

    await expect(scans.recordVerdicts(verdicts)).resolves.toBe(true);
    await expect(scans.recordVerdicts(verdicts)).resolves.toBe(false);

    const detected = (await outbox(db)).filter(
      (row) => row.routing_key === ROUTING_KEY.ThreatsDetected,
    );
    expect(detected).toHaveLength(1);
    expect(detected[0].payload).toMatchObject({ scanId: scan.scanId, hashes: [MALWARE] });
  });

  it('records a clean verdict without a transaction and ignores its redelivery', async () => {
    const scan = scanEvent();
    await scans.recordScan(scan);
    const transaction = vi.spyOn(db, 'transaction');
    const verdicts = { scanId: scan.scanId, endpointUuid: ENDPOINT, maliciousHashes: [] };

    await expect(scans.recordVerdicts(verdicts)).resolves.toBe(true);
    await expect(scans.recordVerdicts(verdicts)).resolves.toBe(false);

    expect(transaction).not.toHaveBeenCalled();
    const { rows } = await db.query<{ analyzed: boolean; malicious_count: number }>(
      'SELECT analyzed_at IS NOT NULL AS analyzed, malicious_count FROM state.scans',
    );
    expect(rows).toEqual([{ analyzed: true, malicious_count: 0 }]);
    expect(await outbox(db)).toHaveLength(1);
  });

  it('files threats under the endpoint that sent the scan, whatever the verdicts event says', async () => {
    const scan = scanEvent();
    await scans.recordScan(scan);

    await scans.recordVerdicts({
      scanId: scan.scanId,
      endpointUuid: '99999999-9999-4999-8999-999999999999',
      maliciousHashes: [MALWARE],
    });

    const { rows } = await db.query<{ endpoint_uuid: string }>(
      'SELECT endpoint_uuid::text FROM state.threats',
    );
    expect(rows).toEqual([{ endpoint_uuid: ENDPOINT }]);
    const detected = (await outbox(db)).find(
      (row) => row.routing_key === ROUTING_KEY.ThreatsDetected,
    );
    expect(detected?.payload).toMatchObject({ endpointUuid: ENDPOINT });
  });

  it('keeps a threat eliminated when a failed answer is processed after it', async () => {
    const scan = scanEvent();
    await scans.recordScan(scan);
    await scans.recordVerdicts({
      scanId: scan.scanId,
      endpointUuid: ENDPOINT,
      maliciousHashes: [MALWARE],
    });
    const answer = (status: FinalEliminationStatus, receivedAt: string) =>
      scans.recordElimination({
        commandId: 'c-1',
        scanId: scan.scanId,
        endpointUuid: ENDPOINT,
        results: [{ hash: MALWARE, status }],
        receivedAt,
      });

    await answer(EliminationStatus.Failed, '2026-11-02T10:01:00.000Z');
    await answer(EliminationStatus.Eliminated, '2026-11-02T10:03:00.000Z');
    // A duplicate terminate answered after the file was gone, or an older answer redelivered late.
    await answer(EliminationStatus.Failed, '2026-11-02T10:02:00.000Z');

    const { rows } = await db.query<{ status: string }>('SELECT status FROM state.threats');
    expect(rows).toEqual([{ status: EliminationStatus.Eliminated }]);
  });

  it.each([[[]], [[MALWARE]]])(
    'parks verdicts for a scan it never stored (malicious hashes %j)',
    async (maliciousHashes) => {
      await expect(
        scans.recordVerdicts({
          scanId: '00000000-0000-4000-8000-999999999999',
          endpointUuid: ENDPOINT,
          maliciousHashes,
        }),
      ).rejects.toBeInstanceOf(NonRetryableError);
    },
  );

  it('applies elimination results and counts the answer as TCP contact, in one statement', async () => {
    const scan = scanEvent({ receivedAt: '2026-11-02T10:00:00.000Z' });
    await scans.recordScan(scan);
    await scans.recordVerdicts({
      scanId: scan.scanId,
      endpointUuid: ENDPOINT,
      maliciousHashes: [MALWARE],
    });
    const transaction = vi.spyOn(db, 'transaction');

    await scans.recordElimination({
      commandId: 'c-1',
      scanId: scan.scanId,
      endpointUuid: ENDPOINT,
      results: [{ hash: MALWARE, status: EliminationStatus.Eliminated }],
      receivedAt: '2026-11-02T10:01:00.000Z',
      nextExpectedAt: '2026-11-02T10:30:00.000Z',
    });

    const { rows } = await db.query<{ status: string }>('SELECT status FROM state.threats');
    expect(rows).toEqual([{ status: EliminationStatus.Eliminated }]);
    const endpoint = await db.query<{
      last_seen_at: Date;
      next_expected_at: Date;
      last_communication_type: string;
    }>('SELECT last_seen_at, next_expected_at, last_communication_type FROM state.endpoints');
    expect(endpoint.rows[0]).toEqual({
      last_seen_at: new Date('2026-11-02T10:01:00.000Z'),
      next_expected_at: new Date('2026-11-02T10:30:00.000Z'),
      last_communication_type: CommunicationType.Tcp,
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("ignores elimination results for another endpoint's scan", async () => {
    const scan = scanEvent();
    await scans.recordScan(scan);
    await scans.recordScan(scanEvent({ endpointUuid: OTHER_ENDPOINT }));
    await scans.recordVerdicts({
      scanId: scan.scanId,
      endpointUuid: ENDPOINT,
      maliciousHashes: [MALWARE],
    });

    await scans.recordElimination({
      commandId: 'c-1',
      scanId: scan.scanId,
      endpointUuid: OTHER_ENDPOINT,
      results: [{ hash: MALWARE, status: EliminationStatus.Eliminated }],
      receivedAt: LATER,
    });

    const { rows } = await db.query<{ status: string }>('SELECT status FROM state.threats');
    expect(rows).toEqual([{ status: EliminationStatus.Pending }]);
  });

  it('keeps the next expected time when an answer does not give one', async () => {
    await scans.recordScan(scanEvent({ nextExpectedAt: '2026-11-02T10:05:00.000Z' }));

    await scans.recordElimination({
      commandId: 'c-1',
      scanId: '00000000-0000-4000-8000-999999999999',
      endpointUuid: ENDPOINT,
      results: [],
      receivedAt: '2026-11-02T10:01:00.000Z',
    });

    const endpoint = await db.query<{ next_expected_at: Date }>(
      'SELECT next_expected_at FROM state.endpoints',
    );
    expect(endpoint.rows[0].next_expected_at).toEqual(new Date('2026-11-02T10:05:00.000Z'));
  });

  describe('pending scan', () => {
    const COMMAND = 'c0000000-0000-4000-8000-000000000001';
    const requested = {
      commandId: COMMAND,
      endpointUuid: ENDPOINT,
      requestedAt: '2026-11-02T10:01:00.000Z',
    };

    async function pending() {
      const { rows } = await db.query<{ scan_requested_at: Date | null }>(
        'SELECT scan_requested_at FROM state.endpoints',
      );
      return rows[0].scan_requested_at;
    }

    beforeEach(async () => {
      await scans.recordScan(scanEvent());
    });

    it('is open from the request until a report answers that command', async () => {
      await scans.recordScanRequest(requested);
      expect(await pending()).toEqual(new Date(requested.requestedAt));

      // A report the endpoint sent on its own does not answer it.
      await scans.recordScan(scanEvent({ receivedAt: '2026-11-02T10:02:00.000Z' }));
      expect(await pending()).not.toBeNull();

      await scans.recordScan(
        scanEvent({ commandId: COMMAND, receivedAt: '2026-11-02T10:03:00.000Z' }),
      );
      expect(await pending()).toBeNull();
    });

    it('stays closed when the request arrives after its answer', async () => {
      await scans.recordScan(scanEvent({ commandId: COMMAND }));

      await scans.recordScanRequest(requested);

      expect(await pending()).toBeNull();
    });

    it("opens even when another endpoint's report already carried that command id", async () => {
      await scans.recordScan(scanEvent({ endpointUuid: OTHER_ENDPOINT, commandId: COMMAND }));

      await scans.recordScanRequest(requested);

      const { rows } = await db.query<{ scan_requested_at: Date | null }>(
        'SELECT scan_requested_at FROM state.endpoints WHERE uuid = $1',
        [ENDPOINT],
      );
      expect(rows[0].scan_requested_at).toEqual(new Date(requested.requestedAt));
    });

    it('keeps the newer request when an older one arrives late', async () => {
      const newer = { ...requested, commandId: 'c0000000-0000-4000-8000-000000000002' };
      await scans.recordScanRequest({ ...newer, requestedAt: '2026-11-02T10:05:00.000Z' });

      await scans.recordScanRequest(requested);

      expect(await pending()).toEqual(new Date('2026-11-02T10:05:00.000Z'));
    });
  });
});

describe('migration 002-last-scan-received-at', () => {
  it('backfills the last scan time of existing endpoints, so a late report cannot replace it', async () => {
    const db = await createInProcessDatabase();
    try {
      await migrate(
        db,
        SCHEMA,
        MIGRATIONS.filter((migration) => migration.id < '002'),
      );
      const newest = scanEvent({ receivedAt: '2026-11-02T10:02:00.000Z' });
      await db.query(
        `INSERT INTO state.endpoints
           (uuid, last_seen_at, last_contact_at, last_communication_type, last_scan_id)
         VALUES ($1, $2, $2, 'REST', $3)`,
        [ENDPOINT, newest.receivedAt, newest.scanId],
      );
      await db.query(
        `INSERT INTO state.scans (id, endpoint_uuid, communication_type, received_at,
                                  next_expected_at, hashes)
         VALUES ($1, $2, 'REST', $3, $3, '{}')`,
        [newest.scanId, ENDPOINT, newest.receivedAt],
      );

      await migrate(db, SCHEMA, MIGRATIONS);
      await new ScansService(db).recordScan(scanEvent({ receivedAt: '2026-11-02T10:01:00.000Z' }));

      const { rows } = await db.query<{ last_scan_id: string }>(
        'SELECT last_scan_id FROM state.endpoints',
      );
      expect(rows[0]?.last_scan_id).toBe(newest.scanId);
    } finally {
      await db.close();
    }
  });
});

describe('migration 003-drop-unused-indexes', () => {
  it('leaves only indexes that a query uses', async () => {
    const db = await migratedDatabase();
    try {
      const { rows } = await db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = 'state' AND tablename IN ('scans', 'threats') ORDER BY indexname`,
      );
      expect(rows.map((row) => row.indexname)).toEqual([
        'scans_command_idx',
        'scans_pkey',
        'threats_pkey',
      ]);
    } finally {
      await db.close();
    }
  });
});
