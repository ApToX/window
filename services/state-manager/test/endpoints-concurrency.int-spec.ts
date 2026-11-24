import { type Database, migrate, type Queryable } from '@window/database';
import { createServerDatabase, POSTGRES_SERVER_URL } from '@window/database/testing';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';
import { EndpointsService } from '../src/endpoints/endpoints.service.js';
import { ScansService } from '../src/scans/scans.service.js';
import { config, ENDPOINT, MALWARE, scanEvent } from './fixtures.js';

describe.skipIf(!POSTGRES_SERVER_URL)('EndpointsService on a real Postgres', () => {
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

  /**
   * The database as the service sees it, except that a write commits from another session right
   * after the service's first read, and every later read waits for that write.
   */
  function writeAfterFirstRead(write: string): Database {
    let firstRead = true;
    let written = (): void => undefined;
    const writeDone = new Promise<void>((resolve) => (written = resolve));
    const reader = (target: Queryable): Queryable => ({
      query: async <T>(sql: string, params?: unknown[]) => {
        if (!sql.trimStart().startsWith('SELECT')) {
          return target.query<T>(sql, params);
        }
        if (!firstRead) {
          await writeDone;
          return target.query<T>(sql, params);
        }
        firstRead = false;
        const result = await target.query<T>(sql, params);
        await db.query(write);
        written();
        return result;
      },
    });
    return {
      ...reader(db),
      transaction: (work) => db.transaction((tx) => work(reader(tx))),
      close: () => db.close(),
    };
  }

  it('gives an endpoint page and its total from the same moment', async () => {
    await scans.recordScan(scanEvent());
    const endpoints = new EndpointsService(
      writeAfterFirstRead(
        `INSERT INTO state.endpoints (uuid, last_seen_at, last_contact_at, last_communication_type)
         VALUES ('99999999-9999-4999-8999-999999999999', now(), now(), 'TCP')`,
      ),
      config,
    );

    const page = await endpoints.listEndpoints({
      page: 1,
      pageSize: 100,
      sortBy: 'lastSeenAt',
      sortDir: 'desc',
    });

    expect(page.total).toBe(page.items.length);
  });

  it('gives a threat page and its total from the same moment', async () => {
    const scan = scanEvent();
    await scans.recordScan(scan);
    await scans.recordVerdicts({
      scanId: scan.scanId,
      endpointUuid: ENDPOINT,
      maliciousHashes: [MALWARE],
    });
    const endpoints = new EndpointsService(
      writeAfterFirstRead(
        `INSERT INTO state.threats (scan_id, hash, endpoint_uuid, status, detected_at, updated_at)
         VALUES ('${scan.scanId}', 'ffffffffffffffffffffffffffffffff', '${ENDPOINT}', 'pending',
                 now(), now())`,
      ),
      config,
    );

    const page = await endpoints.listLastScanThreats(ENDPOINT, { page: 1, pageSize: 100 });

    expect(page.total).toBe(page.items.length);
  });

  it.each([
    ['lastSeenAt', 'asc'],
    ['lastSeenAt', 'desc'],
    ['nextExpectedAt', 'asc'],
    ['nextExpectedAt', 'desc'],
  ] as const)('reads the endpoint list sorted by %s %s in index order', async (sortBy, sortDir) => {
    let listSql = '';
    let listParams: unknown[] = [];
    const capture: Queryable = {
      query: async <T>(sql: string, params?: unknown[]) => {
        if (sql.includes('ORDER BY')) {
          [listSql, listParams] = [sql, params ?? []];
        }
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    await new EndpointsService(
      { ...capture, transaction: (work) => work(capture), close: async () => undefined },
      config,
    ).listEndpoints({ page: 1, pageSize: 20, sortBy, sortDir });

    // Seq scans off, so the planner picks an index and the plan shows whether its order fits.
    const plan = await db.transaction(async (tx) => {
      await tx.query('SET LOCAL enable_seqscan = off');
      const { rows } = await tx.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${listSql}`, listParams);
      return rows.map((row) => row['QUERY PLAN']).join('\n');
    });

    expect(plan).toContain('Presorted Key');
  });
});
