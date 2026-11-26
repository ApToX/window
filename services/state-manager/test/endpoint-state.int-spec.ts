import { NotFoundException } from '@nestjs/common';
import { EndpointState } from '@window/contracts';
import type { Database, Queryable } from '@window/database';
import { ConnectionsService } from '../src/connections/connections.service.js';
import { EndpointsService } from '../src/endpoints/endpoints.service.js';
import { ScansService } from '../src/scans/scans.service.js';
import { config, ENDPOINT, MALWARE, migratedDatabase, scanEvent } from './fixtures.js';

const ACTIVE = '11111111-1111-4111-8111-111111111111';
const UNSTABLE = '22222222-2222-4222-8222-222222222222';
const INACTIVE = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-11-02T12:00:00.000Z');

const base = { page: 1, pageSize: 20, sortBy: 'state', sortDir: 'asc' } as const;
const CONNECTION = '44444444-4444-4444-8444-444444444444';
const FIRST_PAGE = { page: 1, pageSize: 20 };

describe('EndpointsService', () => {
  let db: Database;
  let endpoints: EndpointsService;
  let scans: ScansService;
  let connections: ConnectionsService;

  beforeEach(async () => {
    db = await migratedDatabase();
    endpoints = new EndpointsService(db, config);
    scans = new ScansService(db);
    connections = new ConnectionsService(db);
  });

  async function stateOf(uuid: string, now = NOW) {
    const page = await endpoints.listEndpoints(base, now);
    return page.items.find((item) => item.uuid === uuid);
  }

  afterEach(async () => {
    await db.close();
  });

  async function seedThreeStates(): Promise<void> {
    // Expected again in the future.
    await scans.recordScan(
      scanEvent({
        endpointUuid: ACTIVE,
        receivedAt: '2026-11-02T11:55:00Z',
        nextExpectedAt: '2026-11-02T12:05:00Z',
        hashes: [],
      }),
    );
    // Missed its call 50 minutes ago, last contact one hour ago.
    await scans.recordScan(
      scanEvent({
        endpointUuid: UNSTABLE,
        receivedAt: '2026-11-02T11:00:00Z',
        nextExpectedAt: '2026-11-02T11:10:00Z',
        hashes: [],
      }),
    );
    // Missed its call and was last seen more than a day ago.
    await scans.recordScan(
      scanEvent({
        endpointUuid: INACTIVE,
        receivedAt: '2026-11-01T11:00:00Z',
        nextExpectedAt: '2026-11-01T11:10:00Z',
        hashes: [],
      }),
    );
  }

  it('derives active, unstable and inactive from the contact timestamps', async () => {
    await seedThreeStates();

    const page = await endpoints.listEndpoints(base, NOW);

    expect(page.items.map((item) => [item.uuid, item.state])).toEqual([
      [ACTIVE, EndpointState.Active],
      [UNSTABLE, EndpointState.Unstable],
      [INACTIVE, EndpointState.Inactive],
    ]);
  });

  it('honours a configured inactivity threshold', async () => {
    await seedThreeStates();
    const strict = new EndpointsService(db, { ...config, inactiveAfterMs: 30 * 60 * 1000 });

    const page = await strict.listEndpoints(base, NOW);

    expect(page.items.find((item) => item.uuid === UNSTABLE)?.state).toBe(EndpointState.Inactive);
  });

  it('sorts and paginates on the server and reports the total', async () => {
    await seedThreeStates();

    const page = await endpoints.listEndpoints(
      { page: 2, pageSize: 2, sortBy: 'lastSeenAt', sortDir: 'desc' },
      NOW,
    );

    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.uuid)).toEqual([INACTIVE]);
  });

  it('counts the threats of the last scan only', async () => {
    const first = scanEvent({ receivedAt: '2026-11-02T10:00:00Z' });
    await scans.recordScan(first);

    const [analysing] = (await endpoints.listEndpoints(base, NOW)).items;
    expect(analysing.threatsCount).toBeNull();

    await scans.recordVerdicts({
      scanId: first.scanId,
      endpointUuid: ENDPOINT,
      maliciousHashes: [MALWARE],
    });

    const [withThreat] = (await endpoints.listEndpoints(base, NOW)).items;
    expect(withThreat.threatsCount).toBe(1);
    expect(await endpoints.listLastScanThreats(ENDPOINT, FIRST_PAGE)).toMatchObject({
      items: [{ hash: MALWARE, status: 'pending' }],
      total: 1,
    });

    await scans.recordScan(scanEvent({ receivedAt: '2026-11-02T11:00:00Z', hashes: [] }));

    const [clean] = (await endpoints.listEndpoints(base, NOW)).items;
    expect(clean.threatsCount).toBe(0);
    expect(await endpoints.listLastScanThreats(ENDPOINT, FIRST_PAGE)).toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
    });
  });

  it('keeps a connected endpoint active even past its next expected time', async () => {
    await seedThreeStates();
    await connections.recordConnection({
      endpointUuid: INACTIVE,
      connectionId: CONNECTION,
      connectedAt: '2026-11-02T11:59:00Z',
      connectedUntil: '2026-11-02T12:01:00Z',
    });

    expect(await stateOf(INACTIVE)).toMatchObject({
      state: EndpointState.Active,
      connected: true,
      // Saying hello without a next expected time keeps the one it gave before.
      nextExpectedAt: '2026-11-01T11:10:00.000Z',
    });
  });

  it('turns unstable once the connection lease runs out', async () => {
    await connections.recordConnection({
      endpointUuid: ACTIVE,
      connectionId: CONNECTION,
      connectedAt: '2026-11-02T11:00:00Z',
      connectedUntil: '2026-11-02T11:01:30Z',
      nextExpectedAt: '2026-11-02T11:05:00Z',
    });

    expect(await stateOf(ACTIVE)).toMatchObject({
      state: EndpointState.Unstable,
      connected: false,
    });
  });

  it('treats an endpoint that never gave a next expected time as overdue once disconnected', async () => {
    const connection = { endpointUuid: ACTIVE, connectionId: CONNECTION };
    await connections.recordConnection({
      ...connection,
      connectedAt: '2026-11-02T11:58:00Z',
      connectedUntil: '2026-11-02T12:30:00Z',
    });
    expect(await stateOf(ACTIVE)).toMatchObject({
      state: EndpointState.Active,
      nextExpectedAt: null,
    });

    await connections.recordDisconnection({
      ...connection,
      disconnectedAt: '2026-11-02T11:59:00Z',
    });

    expect(await stateOf(ACTIVE)).toMatchObject({
      state: EndpointState.Unstable,
      connected: false,
      nextExpectedAt: null,
      lastSeenAt: '2026-11-02T11:59:00.000Z',
    });
    expect(await stateOf(ACTIVE, new Date('2026-11-03T12:00:00Z'))).toMatchObject({
      state: EndpointState.Inactive,
    });
  });

  it('sorts endpoints without a next expected time last in both directions', async () => {
    await seedThreeStates();
    await connections.recordConnection({
      endpointUuid: ENDPOINT,
      connectionId: CONNECTION,
      connectedAt: '2026-11-02T11:59:00Z',
      connectedUntil: '2026-11-02T12:30:00Z',
    });

    for (const sortDir of ['asc', 'desc'] as const) {
      const page = await endpoints.listEndpoints(
        { ...base, sortBy: 'nextExpectedAt', sortDir },
        NOW,
      );
      expect(page.items.at(-1)?.uuid).toBe(ENDPOINT);
    }
  });

  it('pages the threats of the last scan by hash, with the total', async () => {
    const hashes = ['c', 'a', 'b'].map((digit) => digit.repeat(32));
    const scan = scanEvent({ hashes });
    await scans.recordScan(scan);
    await scans.recordVerdicts({
      scanId: scan.scanId,
      endpointUuid: ENDPOINT,
      maliciousHashes: hashes,
    });

    const pages = await Promise.all(
      [1, 2].map((page) => endpoints.listLastScanThreats(ENDPOINT, { page, pageSize: 2 })),
    );

    expect(pages.map((page) => page.items.map((threat) => threat.hash[0]))).toEqual([
      ['a', 'b'],
      ['c'],
    ]);
    expect(pages[1]).toMatchObject({ total: 3, page: 2, pageSize: 2 });
  });

  it('rejects the threats of an unknown endpoint as not found', async () => {
    await expect(endpoints.listLastScanThreats(ACTIVE, FIRST_PAGE)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  describe('state boundaries (inactive after 24 h)', () => {
    const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();
    const DAY = 24 * 60 * 60 * 1000;

    it.each([
      ['due exactly now', at(-60_000), at(0), EndpointState.Active],
      ['overdue by 1 ms', at(-60_000), at(-1), EndpointState.Unstable],
      ['overdue, seen 1 ms short of a day ago', at(-DAY + 1), at(-DAY + 2), EndpointState.Unstable],
      ['overdue, seen exactly a day ago', at(-DAY), at(-DAY + 1), EndpointState.Inactive],
    ])('%s is %s', async (_case, receivedAt, nextExpectedAt, state) => {
      await scans.recordScan(scanEvent({ endpointUuid: ACTIVE, receivedAt, nextExpectedAt }));

      expect(await stateOf(ACTIVE)).toMatchObject({ state });
    });

    it.each([
      ['a lease ending 1 ms from now', at(1), EndpointState.Active, true],
      ['a lease ending exactly now', at(0), EndpointState.Unstable, false],
    ])('with %s it is %s', async (_case, connectedUntil, state, connected) => {
      await connections.recordConnection({
        endpointUuid: ACTIVE,
        connectionId: CONNECTION,
        connectedAt: at(-60_000),
        connectedUntil,
      });

      expect(await stateOf(ACTIVE)).toMatchObject({ state, connected });
    });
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
