import { CommunicationType } from '@window/contracts';
import type { Database } from '@window/database';
import { ConnectionsService } from '../src/connections/connections.service.js';
import { ScansService } from '../src/scans/scans.service.js';
import { ENDPOINT, migratedDatabase, scanEvent } from './fixtures.js';

const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';

interface EndpointRow {
  last_seen_at: Date;
  next_expected_at: Date | null;
  last_communication_type: string;
  connection_id: string | null;
  connected_until: Date | null;
}

describe('ConnectionsService', () => {
  let db: Database;
  let connections: ConnectionsService;

  beforeEach(async () => {
    db = await migratedDatabase();
    connections = new ConnectionsService(db);
  });

  afterEach(async () => {
    await db.close();
  });

  async function endpoint(): Promise<EndpointRow | undefined> {
    const { rows } = await db.query<EndpointRow>(
      `SELECT last_seen_at, next_expected_at, last_communication_type,
              connection_id::text AS connection_id, connected_until
         FROM state.endpoints WHERE uuid = $1`,
      [ENDPOINT],
    );
    return rows[0];
  }

  function connected(connectionId: string, connectedAt: string, nextExpectedAt?: string) {
    return connections.recordConnection({
      endpointUuid: ENDPOINT,
      connectionId,
      connectedAt,
      connectedUntil: new Date(Date.parse(connectedAt) + 90_000).toISOString(),
      nextExpectedAt,
    });
  }

  it('registers an endpoint seen for the first time over TCP', async () => {
    await connected(FIRST, '2026-11-02T10:00:00.000Z');

    expect(await endpoint()).toEqual({
      last_seen_at: new Date('2026-11-02T10:00:00.000Z'),
      next_expected_at: null,
      last_communication_type: CommunicationType.Tcp,
      connection_id: FIRST,
      connected_until: new Date('2026-11-02T10:01:30.000Z'),
    });
  });

  it('takes the next expected time from hello when it has one', async () => {
    await connected(FIRST, '2026-11-02T10:00:00.000Z', '2026-11-02T10:15:00.000Z');

    expect((await endpoint())?.next_expected_at).toEqual(new Date('2026-11-02T10:15:00.000Z'));
  });

  it('does not move last seen backwards when the hello is older than a report', async () => {
    await new ScansService(db).recordScan(
      scanEvent({ receivedAt: '2026-11-02T11:00:00.000Z', hashes: [] }),
    );

    await connected(FIRST, '2026-11-02T10:00:00.000Z', '2026-11-02T10:15:00.000Z');

    expect(await endpoint()).toMatchObject({
      last_seen_at: new Date('2026-11-02T11:00:00.000Z'),
      last_communication_type: CommunicationType.Rest,
      next_expected_at: new Date('2026-11-02T10:05:00.000Z'),
      connection_id: FIRST,
    });
  });

  it('applies a report processed after a later presence check', async () => {
    await connected(FIRST, '2026-11-02T10:00:00.000Z');
    await connections.extendConnectionLeases({
      at: '2026-11-02T10:00:30.000Z',
      connectedUntil: '2026-11-02T10:02:00.000Z',
      connections: [{ endpointUuid: ENDPOINT, connectionId: FIRST }],
    });

    // Received before the presence check, processed after it (a retry, another instance).
    const scan = scanEvent({
      receivedAt: '2026-11-02T10:00:20.000Z',
      nextExpectedAt: '2026-11-02T10:30:00.000Z',
    });
    await new ScansService(db).recordScan(scan);

    expect(await endpoint()).toMatchObject({
      last_seen_at: new Date('2026-11-02T10:00:30.000Z'),
      next_expected_at: new Date('2026-11-02T10:30:00.000Z'),
      last_communication_type: CommunicationType.Rest,
    });
    const { rows } = await db.query<{ last_scan_id: string }>(
      'SELECT last_scan_id FROM state.endpoints WHERE uuid = $1',
      [ENDPOINT],
    );
    expect(rows[0]?.last_scan_id).toBe(scan.scanId);
  });

  it('takes the next expected time of a hello processed after a later presence check', async () => {
    await connected(FIRST, '2026-11-02T10:00:00.000Z');
    await connections.extendConnectionLeases({
      at: '2026-11-02T10:00:30.000Z',
      connectedUntil: '2026-11-02T10:02:00.000Z',
      connections: [{ endpointUuid: ENDPOINT, connectionId: FIRST }],
    });

    await connected(SECOND, '2026-11-02T10:00:20.000Z', '2026-11-02T11:00:00.000Z');

    expect(await endpoint()).toMatchObject({
      last_seen_at: new Date('2026-11-02T10:00:30.000Z'),
      next_expected_at: new Date('2026-11-02T11:00:00.000Z'),
      connection_id: SECOND,
    });
  });

  it('ignores the disconnect of an older connection after a reconnect', async () => {
    await connected(FIRST, '2026-11-02T10:00:00.000Z');
    await connected(SECOND, '2026-11-02T10:00:05.000Z');

    await connections.recordDisconnection({
      endpointUuid: ENDPOINT,
      connectionId: FIRST,
      disconnectedAt: '2026-11-02T10:00:06.000Z',
    });

    expect((await endpoint())?.connection_id).toBe(SECOND);
  });

  it('ignores a connected event older than the recorded connection', async () => {
    await connected(SECOND, '2026-11-02T10:00:05.000Z');
    await connected(FIRST, '2026-11-02T10:00:00.000Z');

    expect((await endpoint())?.connection_id).toBe(SECOND);
  });

  it('closes the connection and keeps the disconnect time as last contact', async () => {
    await connected(FIRST, '2026-11-02T10:00:00.000Z');

    await connections.recordDisconnection({
      endpointUuid: ENDPOINT,
      connectionId: FIRST,
      disconnectedAt: '2026-11-02T10:20:00.000Z',
    });

    expect(await endpoint()).toMatchObject({
      last_seen_at: new Date('2026-11-02T10:20:00.000Z'),
      connection_id: null,
      connected_until: null,
    });
  });

  it('neither revives a closed connection with a late presence nor a redelivered connect', async () => {
    await connected(FIRST, '2026-11-02T10:00:00.000Z');
    await connections.recordDisconnection({
      endpointUuid: ENDPOINT,
      connectionId: FIRST,
      disconnectedAt: '2026-11-02T10:00:20.000Z',
    });

    await connections.extendConnectionLeases({
      at: '2026-11-02T10:00:10.000Z',
      connectedUntil: '2026-11-02T10:01:40.000Z',
      connections: [{ endpointUuid: ENDPOINT, connectionId: FIRST }],
    });
    await connected(FIRST, '2026-11-02T10:00:00.000Z');

    expect(await endpoint()).toMatchObject({ connection_id: null, connected_until: null });
  });

  it('extends the lease of an open connection and counts it as contact', async () => {
    await connected(FIRST, '2026-11-02T10:00:00.000Z');

    await connections.extendConnectionLeases({
      at: '2026-11-02T10:00:30.000Z',
      connectedUntil: '2026-11-02T10:02:00.000Z',
      connections: [
        { endpointUuid: ENDPOINT, connectionId: FIRST },
        // Another instance's connection to an endpoint this database never saw: ignored.
        { endpointUuid: SECOND, connectionId: SECOND },
      ],
    });

    expect(await endpoint()).toMatchObject({
      last_seen_at: new Date('2026-11-02T10:00:30.000Z'),
      connected_until: new Date('2026-11-02T10:02:00.000Z'),
    });
  });
});
