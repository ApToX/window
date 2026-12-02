import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import {
  CommunicationType,
  type ConnectionsPresentEvent,
  type EndpointConnectedEvent,
  MAX_PRESENT_CONNECTIONS,
  QUEUE,
  ROUTING_KEY,
  SCHEDULED_SCAN_KEY,
  type WindowFrame,
} from '@window/contracts';
import { type Database, migrate, type OutboxRelay } from '@window/database';
import { createInProcessDatabase } from '@window/database/testing';
import { type MessageBus, type MessageHandler, NonRetryableError } from '@window/messaging';
import { FakeMessageBus } from '@window/messaging/testing';
import { type Command, CommandsRepository } from '../src/commands/commands.repository.js';
import type { TcpCommanderConfig } from '../src/config/tcp-commander.config.js';
import { EndpointConnectionsService } from '../src/connections/endpoint-connections.service.js';
import { CommandEventsConsumer } from '../src/connections/command-events.consumer.js';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';
import { ScanRequestsService } from '../src/scan-requests/scan-requests.service.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const SCAN = '11111111-1111-4111-8111-111111111111';
const COMMAND = '22222222-2222-4222-8222-222222222222';
const HASH = '44d88612fea8a8f36de82e1278abb02f';

const idleRelay = { nudge: () => undefined } as unknown as OutboxRelay;

const config: TcpCommanderConfig = {
  port: 0,
  tcpPort: 0,
  databaseUrl: '',
  rabbitmqUrl: '',
  sweepIntervalMs: 60_000,
  resendAfterMs: 60_000,
  presenceIntervalMs: 60_000,
  presenceLeaseMs: 90_000,
  maxFrameBytes: 64 * 1024,
  helloTimeoutMs: 10_000,
  idleTimeoutMs: 0,
  maxConnections: 100,
  stallTimeoutMs: 30_000,
};

/** A fake endpoint device speaking the newline-delimited JSON protocol. */
class TestEndpoint {
  private readonly frames: WindowFrame[] = [];
  private waiting?: () => void;
  private buffer = '';

  constructor(readonly socket: Socket) {
    // A server that destroys the socket may reset it; the tests check frames and close, not that.
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      const lines = (this.buffer + chunk.toString()).split('\n');
      this.buffer = lines.pop() ?? '';
      this.frames.push(...lines.filter(Boolean).map((line) => JSON.parse(line) as WindowFrame));
      this.waiting?.();
    });
  }

  /** `allowHalfOpen` plays a device that keeps its side open after the server ends its own. */
  static async connect(port: number, { allowHalfOpen = false } = {}): Promise<TestEndpoint> {
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen });
    await new Promise((resolve) => socket.once('connect', resolve));
    return new TestEndpoint(socket);
  }

  send(frame: object): void {
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  /** Resolves once the server closed the connection. */
  closed(): Promise<void> {
    return this.socket.closed
      ? Promise.resolve()
      : new Promise((resolve) => this.socket.once('close', () => resolve()));
  }

  async next(): Promise<WindowFrame> {
    while (this.frames.length === 0) {
      await new Promise<void>((resolve) => (this.waiting = resolve));
    }
    return this.frames.shift()!;
  }
}

describe('EndpointConnectionsService', () => {
  let db: Database;
  let store: CommandsRepository;
  let publish: ReturnType<typeof vi.fn>;
  let handlers: Map<string, MessageHandler>;
  let server: EndpointConnectionsService;
  let port: number;
  let endpoint: TestEndpoint | undefined;

  beforeEach(async () => {
    db = await createInProcessDatabase();
    await migrate(db, SCHEMA, MIGRATIONS);
    store = new CommandsRepository(db);
    publish = vi.fn().mockResolvedValue(undefined);
    handlers = new Map();
    const bus = {
      publish,
      on: (key: string, handler: MessageHandler) => handlers.set(key, handler),
      onBroadcast: (key: string, handler: MessageHandler) => handlers.set(key, handler),
    } as unknown as MessageBus;

    server = new EndpointConnectionsService(config, store, bus);
    new CommandEventsConsumer(bus, store, server, idleRelay).onModuleInit();
    port = await server.listen(0);
  });

  afterEach(async () => {
    endpoint?.socket.destroy();
    endpoint = undefined;
    await server.onModuleDestroy();
    await db.close();
  });

  async function hello(extra: object = {}): Promise<TestEndpoint> {
    endpoint = await TestEndpoint.connect(port);
    endpoint.send({ type: 'hello', endpointUuid: ENDPOINT, ...extra });
    expect(await endpoint.next()).toEqual({ type: 'welcome' });
    return endpoint;
  }

  // A half-open device never sees `close`, so wait for the server to destroy every socket.
  async function allSocketsDestroyed(): Promise<void> {
    const tcp = server['server']!;
    await vi.waitFor(
      () =>
        new Promise<void>((resolve, reject) =>
          tcp.getConnections((_, count) =>
            count === 0 ? resolve() : reject(new Error(`${count}`)),
          ),
        ),
      { timeout: 3_000 },
    );
  }

  async function openCommands(): Promise<number> {
    const { rows } = await db.query<{ open: number }>(
      'SELECT count(*)::int AS open FROM commander.commands WHERE completed_at IS NULL',
    );
    return rows[0].open;
  }

  async function saveTerminate(): Promise<void> {
    await store.saveCommand({
      id: COMMAND,
      endpointUuid: ENDPOINT,
      type: 'terminate',
      scanId: SCAN,
      hashes: [HASH],
    });
  }

  it('delivers a command stored while the endpoint was offline once it says hello', async () => {
    await handlers.get(ROUTING_KEY.ThreatsDetected)!(
      { commandId: COMMAND, scanId: SCAN, endpointUuid: ENDPOINT, hashes: [HASH] },
      { routingKey: ROUTING_KEY.ThreatsDetected, attempt: 0 },
    );

    const device = await hello();

    expect(await device.next()).toEqual({
      type: 'terminate',
      commandId: COMMAND,
      scanId: SCAN,
      hashes: [HASH],
    });
  });

  it('publishes the connection on hello, registering the endpoint, before welcoming it', async () => {
    await hello({ nextExpectedAt: '2026-11-02T10:05:00Z' });

    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.EndpointConnected,
      expect.objectContaining({
        endpointUuid: ENDPOINT,
        connectionId: expect.any(String),
        nextExpectedAt: '2026-11-02T10:05:00.000Z',
      }),
      expect.anything(),
    );
    const [, connected] = publish.mock.calls[0] as [string, EndpointConnectedEvent];
    expect(Date.parse(connected.connectedUntil) - Date.parse(connected.connectedAt)).toBe(
      config.presenceLeaseMs,
    );
  });

  it('refuses the connection when it cannot be registered', async () => {
    publish.mockRejectedValue(new Error('broker down'));
    endpoint = await TestEndpoint.connect(port);

    endpoint.send({ type: 'hello', endpointUuid: ENDPOINT });

    expect(await endpoint.next()).toMatchObject({ type: 'error' });
    await endpoint.closed();
  });

  it('destroys the connection after a frame over the limit, whatever the device does', async () => {
    endpoint = await TestEndpoint.connect(port, { allowHalfOpen: true });

    endpoint.socket.write('x'.repeat(config.maxFrameBytes + 1)); // no newline, ever

    expect(await endpoint.next()).toMatchObject({ type: 'error' });
    await allSocketsDestroyed();
  });

  it('delivers the error frame to a device that keeps sending past the limit', async () => {
    const chunk = 'x'.repeat(64 * 1024);
    for (let attempt = 0; attempt < 5; attempt++) {
      endpoint = await TestEndpoint.connect(port);

      // Still arriving when the server closes: a reset then could drop the unread error frame.
      for (let i = 0; i < 64; i++) {
        endpoint.socket.write(chunk);
      }

      expect(await endpoint.next()).toMatchObject({ type: 'error' });
      await endpoint.closed();
    }
  });

  it('ignores the frames that follow a rejection that closes the connection', async () => {
    endpoint = await TestEndpoint.connect(port, { allowHalfOpen: true });
    const report = {
      type: 'scan_result',
      scanId: SCAN,
      hashes: [HASH],
      nextExpectedAt: '2026-11-02T10:05:00Z',
    };

    // One chunk: the hello is decoded before the report is rejected.
    endpoint.socket.write(
      `${JSON.stringify(report)}\n${JSON.stringify({ type: 'hello', endpointUuid: ENDPOINT })}\n`,
    );

    expect(await endpoint.next()).toEqual({ type: 'error', message: 'Send hello first' });
    await allSocketsDestroyed();
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes the disconnect of that same connection', async () => {
    const device = await hello();
    const [, connected] = publish.mock.calls[0] as [string, EndpointConnectedEvent];

    device.socket.destroy();

    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledWith(
        ROUTING_KEY.EndpointDisconnected,
        expect.objectContaining({ endpointUuid: ENDPOINT, connectionId: connected.connectionId }),
        expect.anything(),
      ),
    );
  });

  describe('when the endpoint hangs up while its hello is being registered', () => {
    let register: () => void;

    beforeEach(() => {
      publish.mockImplementationOnce(() => new Promise<void>((resolve) => (register = resolve)));
    });

    /** Closes the device, then lets the `endpoint.connected` publish finish. */
    async function hangUpBeforeRegistered(device: TestEndpoint, close: () => void): Promise<void> {
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
      close();
      await device.closed();
      // Give the server side time to see the close.
      await new Promise((resolve) => setTimeout(resolve, 50));
      register();
    }

    it('announces the disconnect and does not keep the connection', async () => {
      endpoint = await TestEndpoint.connect(port);
      endpoint.send({ type: 'hello', endpointUuid: ENDPOINT });
      const device = endpoint;

      await hangUpBeforeRegistered(device, () => device.socket.destroy());

      const [, connected] = publish.mock.calls[0] as [string, EndpointConnectedEvent];
      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledWith(
          ROUTING_KEY.EndpointDisconnected,
          expect.objectContaining({ endpointUuid: ENDPOINT, connectionId: connected.connectionId }),
          expect.anything(),
        ),
      );
      expect(server.isConnected(ENDPOINT)).toBe(false);
    });

    it('still publishes the reports it sent before hanging up', async () => {
      await saveTerminate();
      endpoint = await TestEndpoint.connect(port);
      endpoint.send({ type: 'hello', endpointUuid: ENDPOINT });
      endpoint.send({
        type: 'terminate_result',
        commandId: COMMAND,
        scanId: SCAN,
        results: [{ hash: HASH, status: 'eliminated' }],
      });
      const device = endpoint;

      await hangUpBeforeRegistered(device, () => device.socket.end());

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledWith(
          ROUTING_KEY.EliminationReported,
          expect.objectContaining({ commandId: COMMAND, endpointUuid: ENDPOINT }),
          expect.anything(),
        ),
      );
      expect(server.isConnected(ENDPOINT)).toBe(false);
    });
  });

  it('announces the connections it holds', async () => {
    await hello();
    const [, connected] = publish.mock.calls[0] as [string, EndpointConnectedEvent];

    await server.announcePresence();

    expect(publish).toHaveBeenLastCalledWith(
      ROUTING_KEY.ConnectionsPresent,
      expect.objectContaining({
        connections: [{ endpointUuid: ENDPOINT, connectionId: connected.connectionId }],
      }),
    );
  });

  describe('with more connections than one announcement may list', () => {
    let held: Map<string, { id: string }>;
    const announcedSizes = () =>
      publish.mock.calls
        .filter(([key]) => key === ROUTING_KEY.ConnectionsPresent)
        .map(([, event]) => (event as ConnectionsPresentEvent).connections.length);

    beforeEach(() => {
      held = (server as unknown as { connections: Map<string, { id: string }> }).connections;
      for (let i = 0; i <= MAX_PRESENT_CONNECTIONS; i++) {
        held.set(`endpoint-${i}`, { id: `connection-${i}` });
      }
    });

    afterEach(() => {
      held.clear();
    });

    it('splits the announcement so no event lists more than MAX_PRESENT_CONNECTIONS', async () => {
      await server.announcePresence();

      expect(announcedSizes()).toEqual([MAX_PRESENT_CONNECTIONS, 1]);
    });

    it('still announces the other chunks when one fails', async () => {
      publish.mockRejectedValueOnce(new Error('confirm timeout'));

      await server.announcePresence();

      expect(announcedSizes()).toEqual([MAX_PRESENT_CONNECTIONS, 1]);
    });
  });

  it('pushes a requested scan to a connected endpoint right away', async () => {
    const device = await hello();

    const { commandId } = await new ScanRequestsService(store, server, {
      nudge: () => undefined,
    } as unknown as OutboxRelay).requestScan(ENDPOINT);

    expect(await device.next()).toEqual({ type: 'scan', commandId });
  });

  it('closes a scan command when the endpoint answers it over REST', async () => {
    const { commandId } = await store.openScanCommand(ENDPOINT);

    await handlers.get(ROUTING_KEY.ScanReceived)!(
      {
        scanId: SCAN,
        commandId,
        endpointUuid: ENDPOINT,
        hashes: [],
        nextExpectedAt: '2026-11-02T10:05:00Z',
        communicationType: CommunicationType.Rest,
        receivedAt: '2026-11-02T10:00:00Z',
      },
      { routingKey: ROUTING_KEY.ScanReceived, attempt: 0 },
    );

    expect(await openCommands()).toBe(0);
  });

  it('leaves a terminate command open when a scan report names it', async () => {
    await saveTerminate();

    await handlers.get(ROUTING_KEY.ScanReceived)!(
      {
        scanId: SCAN,
        commandId: COMMAND,
        endpointUuid: ENDPOINT,
        hashes: [],
        nextExpectedAt: '2026-11-02T10:05:00Z',
        communicationType: CommunicationType.Rest,
        receivedAt: '2026-11-02T10:00:00Z',
      },
      { routingKey: ROUTING_KEY.ScanReceived, attempt: 0 },
    );

    expect(await openCommands()).toBe(1);
  });

  it('refuses a scan result whose commandId is not a scan of this endpoint', async () => {
    await saveTerminate();
    const device = await hello();
    await device.next(); // the terminate command

    device.send({
      type: 'scan_result',
      commandId: COMMAND,
      scanId: SCAN,
      hashes: [HASH],
      nextExpectedAt: '2026-11-02T10:05:00Z',
    });

    expect(await device.next()).toEqual({
      type: 'error',
      message: `commandId ${COMMAND} is not a scan command of this endpoint`,
    });
    expect(publish).not.toHaveBeenCalledWith(
      ROUTING_KEY.ScanReceived,
      expect.anything(),
      expect.anything(),
    );
    expect(await openCommands()).toBe(1);
  });

  it('acknowledges a scan result once it is published, and closes its command', async () => {
    await store.saveCommand({ id: COMMAND, endpointUuid: ENDPOINT, type: 'scan' });
    const device = await hello();
    await device.next(); // the scan command

    device.send({
      type: 'scan_result',
      commandId: COMMAND,
      scanId: SCAN,
      hashes: [HASH],
      nextExpectedAt: '2026-11-02T10:05:00Z',
    });

    expect(await device.next()).toEqual({ type: 'ack', ref: SCAN });
    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.ScanReceived,
      expect.objectContaining({
        scanId: SCAN,
        commandId: COMMAND,
        endpointUuid: ENDPOINT,
        communicationType: CommunicationType.Tcp,
      }),
      { messageId: `scan:${SCAN}`, routingKey: ROUTING_KEY.ScanReceived },
    );
    expect(await openCommands()).toBe(0);
  });

  it('routes a scan result that answers no command past tcp-commander', async () => {
    const device = await hello();

    device.send({
      type: 'scan_result',
      scanId: SCAN,
      hashes: [HASH],
      nextExpectedAt: '2026-11-02T10:05:00Z',
    });

    expect(await device.next()).toEqual({ type: 'ack', ref: SCAN });
    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.ScanReceived,
      expect.objectContaining({ scanId: SCAN, commandId: undefined }),
      { messageId: `scan:${SCAN}`, routingKey: SCHEDULED_SCAN_KEY },
    );
  });

  it('publishes a terminate answer as contact with the time it arrived', async () => {
    await saveTerminate();
    const device = await hello();
    await device.next(); // the terminate command

    device.send({
      type: 'terminate_result',
      commandId: COMMAND,
      scanId: SCAN,
      results: [{ hash: HASH, status: 'eliminated' }],
      nextExpectedAt: '2026-11-02T10:05:00Z',
    });

    expect(await device.next()).toEqual({ type: 'ack', ref: COMMAND });
    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.EliminationReported,
      expect.objectContaining({
        commandId: COMMAND,
        receivedAt: expect.any(String),
        nextExpectedAt: '2026-11-02T10:05:00.000Z',
      }),
      { messageId: `eliminated:${COMMAND}` },
    );
  });

  it('tells the endpoint to resend when the broker cannot confirm', async () => {
    await saveTerminate();
    const device = await hello();
    await device.next(); // the terminate command
    publish.mockRejectedValue(new Error('broker down'));

    device.send({
      type: 'terminate_result',
      commandId: COMMAND,
      scanId: SCAN,
      results: [{ hash: HASH, status: 'eliminated' }],
    });

    expect(await device.next()).toMatchObject({ type: 'error', ref: COMMAND });
  });

  it('refuses for good, without a ref, a report the broker can never take', async () => {
    await saveTerminate();
    const device = await hello();
    await device.next(); // the terminate command
    publish.mockRejectedValue(new NonRetryableError('payload fails its schema'));

    device.send({
      type: 'terminate_result',
      commandId: COMMAND,
      scanId: SCAN,
      results: [{ hash: HASH, status: 'eliminated' }],
    });

    expect(await device.next()).toEqual({
      type: 'error',
      message: 'Not accepted: invalid terminate_result',
    });
    expect(await openCommands()).toBe(1);
  });

  it('refuses for good a hello the broker can never take', async () => {
    publish.mockRejectedValue(new NonRetryableError('payload fails its schema'));
    endpoint = await TestEndpoint.connect(port);

    endpoint.send({ type: 'hello', endpointUuid: ENDPOINT });

    expect(await endpoint.next()).toEqual({
      type: 'error',
      message: 'Not accepted: invalid hello',
    });
    await endpoint.closed();
  });

  it('refuses reports before hello', async () => {
    endpoint = await TestEndpoint.connect(port);

    endpoint.send({
      type: 'scan_result',
      scanId: SCAN,
      hashes: [],
      nextExpectedAt: '2026-11-02T10:05:00Z',
    });

    expect(await endpoint.next()).toEqual({ type: 'error', message: 'Send hello first' });
    expect(publish).not.toHaveBeenCalled();
  });

  it('resends unanswered commands when the endpoint reconnects', async () => {
    await store.saveCommand({ id: COMMAND, endpointUuid: ENDPOINT, type: 'scan' });
    const first = await hello();
    expect(await first.next()).toEqual({ type: 'scan', commandId: COMMAND });
    first.socket.destroy();
    await vi.waitFor(() => expect(server.isConnected(ENDPOINT)).toBe(false));

    const second = await hello();

    expect(await second.next()).toEqual({ type: 'scan', commandId: COMMAND });
  });

  it('lets a second hello replace the connection of its endpoint, closing the first', async () => {
    await store.saveCommand({ id: COMMAND, endpointUuid: ENDPOINT, type: 'scan' });
    const first = await hello();
    expect(await first.next()).toEqual({ type: 'scan', commandId: COMMAND });

    const second = await hello();

    expect(await second.next()).toEqual({ type: 'scan', commandId: COMMAND });
    await first.closed();
    expect(server.isConnected(ENDPOINT)).toBe(true);
    expect(server['connections'].get(ENDPOINT)?.closed).toBe(false);
  });

  it('refuses a second hello for an endpoint while its first is being registered', async () => {
    let register!: () => void;
    publish.mockImplementationOnce(() => new Promise<void>((resolve) => (register = resolve)));
    const first = await TestEndpoint.connect(port);
    first.send({ type: 'hello', endpointUuid: ENDPOINT });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));

    // A device that never closes its side must not keep its slot towards TCP_MAX_CONNECTIONS.
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    await new Promise((resolve) => socket.once('connect', resolve));
    const second = new TestEndpoint(socket);
    second.send({ type: 'hello', endpointUuid: ENDPOINT });

    expect(await second.next()).toMatchObject({ type: 'error' });
    await vi.waitFor(() => expect(server['openConnections'].size).toBe(1), { timeout: 3_000 });
    register();
    expect(await first.next()).toEqual({ type: 'welcome' });
    expect(publish).toHaveBeenCalledTimes(1);
    first.socket.destroy();
    socket.destroy();
  });

  it('keeps a connection that said hello in time even if registering it outlasts the deadline', async () => {
    const strictServer = new EndpointConnectionsService(
      { ...config, helloTimeoutMs: 300 },
      store,
      server['bus'],
    );
    const strictPort = await strictServer.listen(0);
    try {
      let register!: () => void;
      publish.mockImplementationOnce(() => new Promise<void>((resolve) => (register = resolve)));
      endpoint = await TestEndpoint.connect(strictPort);
      endpoint.send({ type: 'hello', endpointUuid: ENDPOINT });
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));

      await new Promise((resolve) => setTimeout(resolve, 500));
      register();

      expect(await endpoint.next()).toEqual({ type: 'welcome' });
    } finally {
      await strictServer.onModuleDestroy();
    }
  });

  it('answers a terminate result with the scan of the stored command, and refuses a mismatch', async () => {
    await saveTerminate();
    const device = await hello();
    await device.next(); // the terminate command
    const otherScan = '33333333-3333-4333-8333-333333333333';

    device.send({
      type: 'terminate_result',
      commandId: COMMAND,
      scanId: otherScan,
      results: [{ hash: HASH, status: 'eliminated' }],
    });

    expect(await device.next()).toMatchObject({ type: 'error' });
    expect(publish).not.toHaveBeenCalledWith(
      ROUTING_KEY.EliminationReported,
      expect.anything(),
      expect.anything(),
    );
    expect(await openCommands()).toBe(1);
  });

  it('refuses a terminate result for a command it never sent', async () => {
    const device = await hello();

    device.send({
      type: 'terminate_result',
      commandId: COMMAND,
      scanId: SCAN,
      results: [{ hash: HASH, status: 'eliminated' }],
    });

    expect(await device.next()).toMatchObject({ type: 'error' });
    expect(publish).not.toHaveBeenCalledWith(
      ROUTING_KEY.EliminationReported,
      expect.anything(),
      expect.anything(),
    );
  });

  it('closes a corrupt stored terminate as failed, not as answered', async () => {
    await db.query(
      `INSERT INTO commander.commands (id, endpoint_uuid, type, payload)
       VALUES ($1, $2, 'terminate', '{}'::jsonb)`,
      [COMMAND, ENDPOINT],
    );

    expect(await store.findDueCommands(ENDPOINT, 0)).toEqual([]);

    const { rows } = await db.query<{ failed_reason: string | null }>(
      'SELECT failed_reason FROM commander.commands WHERE completed_at IS NOT NULL',
    );
    expect(rows).toEqual([{ failed_reason: 'corrupt payload' }]);
  });

  it('queues at most one delivery per connection while the database is slow', async () => {
    await hello();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const findDue = vi
      .spyOn(store, 'findDueCommands')
      .mockImplementation(() => slow.then(() => []));

    server.deliverPending(ENDPOINT);
    await vi.waitFor(() => expect(findDue).toHaveBeenCalledTimes(1)); // stuck on the database
    for (let sweep = 0; sweep < 4; sweep++) {
      server.deliverPending(ENDPOINT);
    }
    release();

    await vi.waitFor(() => expect(findDue).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(findDue).toHaveBeenCalledTimes(2);
  });

  describe('sweep', () => {
    const DUE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const SENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const NOTHING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const OFFLINE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const devices: TestEndpoint[] = [];

    const sweep = () => server['sweepDueCommands']();

    async function helloAs(endpointUuid: string): Promise<TestEndpoint> {
      const device = await TestEndpoint.connect(port);
      devices.push(device);
      device.send({ type: 'hello', endpointUuid });
      expect(await device.next()).toEqual({ type: 'welcome' });
      return device;
    }

    async function insertCommand(endpointUuid: string, sentAt: string | null): Promise<string> {
      const id = randomUUID();
      await db.query(
        `INSERT INTO commander.commands (id, endpoint_uuid, type, payload, sent_at)
         VALUES ($1, $2, 'scan', '{}', ${sentAt ?? 'NULL'})`,
        [id, endpointUuid],
      );
      return id;
    }

    afterEach(() => {
      devices.splice(0).forEach((device) => device.socket.destroy());
    });

    it('queries only the held endpoints with a due command, and sends it', async () => {
      const due = await helloAs(DUE);
      await helloAs(SENT);
      await helloAs(NOTHING);
      const dueId = await insertCommand(DUE, null);
      await insertCommand(SENT, 'now()');
      await insertCommand(OFFLINE, null);
      const findDue = vi.spyOn(store, 'findDueCommands');

      await sweep();

      expect(await due.next()).toEqual({ type: 'scan', commandId: dueId });
      expect(findDue.mock.calls).toEqual([[DUE, config.resendAfterMs]]);
    });

    it('resends a command once it has waited resendAfterMs for an answer', async () => {
      const device = await helloAs(DUE);
      const id = await insertCommand(DUE, `now() - interval '61 seconds'`);

      await sweep();

      expect(await device.next()).toEqual({ type: 'scan', commandId: id });
    });

    it('finds exactly the endpoints findDueCommands has due commands for', async () => {
      const resendAfterMs = 60_000;
      const endpoints = [DUE, SENT, NOTHING, OFFLINE, ENDPOINT];
      await insertCommand(DUE, null);
      await insertCommand(SENT, 'now()');
      await insertCommand(OFFLINE, `now() - interval '61 seconds'`);
      const answered = await insertCommand(ENDPOINT, null);
      await db.query('UPDATE commander.commands SET completed_at = now() WHERE id = $1', [
        answered,
      ]);

      const withDue: string[] = [];
      for (const endpointUuid of endpoints) {
        if ((await store.findDueCommands(endpointUuid, resendAfterMs)).length > 0) {
          withDue.push(endpointUuid);
        }
      }
      expect(withDue).toEqual([DUE, OFFLINE]);
      expect((await store.findEndpointsWithDueCommands(endpoints, resendAfterMs)).sort()).toEqual(
        withDue,
      );
    });

    it('logs a failed sweep and sends on the next one', async () => {
      const device = await helloAs(DUE);
      const id = await insertCommand(DUE, null);
      const logged = vi.spyOn(server['logger'], 'error').mockImplementation(() => undefined);
      vi.spyOn(store, 'findEndpointsWithDueCommands').mockRejectedValueOnce(new Error('db down'));

      await sweep();
      expect(logged).toHaveBeenCalledWith('Could not sweep for due commands', 'Error: db down');

      await sweep();
      expect(await device.next()).toEqual({ type: 'scan', commandId: id });
    });

    it('skips a sweep while the previous one is still running', async () => {
      await helloAs(DUE);
      let release!: (dueEndpoints: string[]) => void;
      const findEndpoints = vi
        .spyOn(store, 'findEndpointsWithDueCommands')
        .mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));

      const first = sweep();
      await sweep();
      await sweep();
      expect(findEndpoints).toHaveBeenCalledTimes(1);

      release([]);
      await first;
      await sweep();
      expect(findEndpoints).toHaveBeenCalledTimes(2);
    });
  });

  describe('open commands on hello', () => {
    const devices: TestEndpoint[] = [];

    async function connectAs(endpointUuid: string): Promise<TestEndpoint> {
      const device = await TestEndpoint.connect(port);
      devices.push(device);
      device.send({ type: 'hello', endpointUuid });
      return device;
    }

    async function insertTerminate(endpointUuid: string, secondsAgo: number): Promise<string> {
      const id = randomUUID();
      await db.query(
        `INSERT INTO commander.commands (id, endpoint_uuid, type, payload, created_at, sent_at)
         VALUES ($1, $2, 'terminate', $3, now() - $4 * interval '1 second', now())`,
        [id, endpointUuid, JSON.stringify({ scanId: SCAN, hashes: [HASH] }), secondsAgo],
      );
      return id;
    }

    afterEach(() => {
      devices.splice(0).forEach((device) => device.socket.destroy());
    });

    it('reads the commands of hellos that arrive during a read in one query, and sends each its own in order', async () => {
      const endpoints = Array.from({ length: 20 }, () => randomUUID());
      const expected = new Map<string, string[]>();
      for (const endpointUuid of endpoints.slice(0, 3)) {
        // Inserted newest first, so only created_at gives the order.
        const newer = await insertTerminate(endpointUuid, 1);
        const older = await insertTerminate(endpointUuid, 2);
        expected.set(endpointUuid, [older, newer]);
      }
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const read = store.findDueCommandsOf.bind(store);
      const readMany = vi
        .spyOn(store, 'findDueCommandsOf')
        .mockImplementationOnce((uuids, resendAfterMs) =>
          held.then(() => read(uuids, resendAfterMs)),
        );
      const readOne = vi.spyOn(store, 'findDueCommands');

      const connected = await Promise.all(endpoints.map((uuid) => connectAs(uuid)));
      await vi.waitFor(() =>
        expect(
          (readMany.mock.calls[0]?.[0].length ?? 0) +
            (server['nextHelloRead']?.endpointUuids.length ?? 0),
        ).toBe(endpoints.length),
      );
      release();

      for (const [index, device] of connected.entries()) {
        expect(await device.next()).toEqual({ type: 'welcome' });
        for (const commandId of expected.get(endpoints[index]) ?? []) {
          expect(await device.next()).toMatchObject({ type: 'terminate', commandId });
        }
      }
      expect(readMany).toHaveBeenCalledTimes(2);
      expect(readMany.mock.calls.flatMap(([uuids]) => uuids).sort()).toEqual([...endpoints].sort());
      expect(readOne).not.toHaveBeenCalled();
    });

    it('reads for each connection on its own when the shared read fails', async () => {
      const id = await insertTerminate(ENDPOINT, 1);
      const logged = vi.spyOn(server['logger'], 'error').mockImplementation(() => undefined);
      vi.spyOn(store, 'findDueCommandsOf').mockRejectedValueOnce(new Error('db down'));

      const device = await connectAs(ENDPOINT);

      expect(await device.next()).toEqual({ type: 'welcome' });
      expect(await device.next()).toMatchObject({ type: 'terminate', commandId: id });
      expect(logged).toHaveBeenCalledWith(
        'Could not read the open commands of new connections',
        'Error: db down',
      );
    });

    it('handles a report sent right after hello once the commands are sent', async () => {
      const id = await insertTerminate(ENDPOINT, 1);

      const device = await connectAs(ENDPOINT);
      device.send({
        type: 'terminate_result',
        commandId: id,
        scanId: SCAN,
        results: [{ hash: HASH, status: 'eliminated' }],
      });

      expect(await device.next()).toEqual({ type: 'welcome' });
      expect(await device.next()).toMatchObject({ type: 'terminate', commandId: id });
      expect(await device.next()).toEqual({ type: 'ack', ref: id });
      expect(await openCommands()).toBe(0);
    });

    it('reads for a lone hello at once, in one query', async () => {
      const id = await insertTerminate(ENDPOINT, 1);
      const readMany = vi.spyOn(store, 'findDueCommandsOf');
      const started = performance.now();

      const device = await connectAs(ENDPOINT);

      expect(await device.next()).toEqual({ type: 'welcome' });
      expect(await device.next()).toMatchObject({ type: 'terminate', commandId: id });
      expect(readMany.mock.calls).toEqual([[[ENDPOINT], 0]]);
      // Generous for a slow CI machine; a batching window would be a fixed delay on every hello.
      expect(performance.now() - started).toBeLessThan(1_000);
    });

    it('reads for many endpoints what findDueCommands reads for each', async () => {
      const [never, sent, answered, none] = Array.from({ length: 4 }, () => randomUUID());
      const neverIds = [await insertTerminate(never, 2), await insertTerminate(never, 1)];
      await db.query(`UPDATE commander.commands SET sent_at = NULL WHERE id = $1`, [neverIds[0]]);
      await insertTerminate(sent, 1);
      const answeredId = await insertTerminate(answered, 1);
      await store.completeCommand(answeredId, answered, 'terminate');
      const endpoints = [never, sent, answered, none];

      for (const resendAfterMs of [0, 60_000]) {
        const each = new Map<string, Command[]>();
        for (const endpointUuid of endpoints) {
          const due = await store.findDueCommands(endpointUuid, resendAfterMs);
          if (due.length > 0) {
            each.set(endpointUuid, due);
          }
        }
        expect(await store.findDueCommandsOf(endpoints, resendAfterMs)).toEqual(each);
      }
      expect(
        (await store.findDueCommandsOf(endpoints, 0)).get(never)?.map((command) => command.id),
      ).toEqual(neverIds);
    });
  });

  it('limits the number of open connections', () => {
    expect(server['server']!.maxConnections).toBe(config.maxConnections);
  });

  it('shuts down while a connection has not said hello', async () => {
    endpoint = await TestEndpoint.connect(port);

    await server.onModuleDestroy();

    await endpoint.closed();
  });
});

describe('two tcp-commander instances on one database', () => {
  let db: Database;
  let holder: EndpointConnectionsService | undefined;
  let holderBus: FakeMessageBus;
  let other: EndpointConnectionsService | undefined;
  let otherBus: FakeMessageBus;
  let device: TestEndpoint | undefined;

  beforeEach(async () => {
    db = await createInProcessDatabase();
    await migrate(db, SCHEMA, MIGRATIONS);
  });

  afterEach(async () => {
    device?.socket.destroy();
    device = undefined;
    await Promise.all([holder?.onModuleDestroy(), other?.onModuleDestroy()]);
    await db.close();
  });

  /** Starts both instances; the endpoint's socket is on `holder`, and it has said hello. */
  async function startInstances(sweepIntervalMs: number): Promise<TestEndpoint> {
    const instance = () => {
      const bus = new FakeMessageBus(QUEUE.TcpCommander);
      const store = new CommandsRepository(db);
      const connections = new EndpointConnectionsService(
        { ...config, sweepIntervalMs },
        store,
        bus.asBus(),
      );
      new CommandEventsConsumer(bus.asBus(), store, connections, idleRelay).onModuleInit();
      return { bus, connections };
    };
    const first = instance();
    const second = instance();
    holder = first.connections;
    holderBus = first.bus;
    other = second.connections;
    otherBus = second.bus;
    const [holderPort] = await Promise.all([holder.listen(0), other.listen(0)]);

    // The RabbitMQ queue may hand events to `other`.
    const endpoint = await TestEndpoint.connect(holderPort);
    device = endpoint;
    endpoint.send({ type: 'hello', endpointUuid: ENDPOINT });
    expect(await endpoint.next()).toEqual({ type: 'welcome' });
    return endpoint;
  }

  async function pendingHints(): Promise<unknown[]> {
    const { rows } = await db.query<{ payload: unknown }>(
      `SELECT payload FROM commander.outbox WHERE routing_key = 'commands.pending' ORDER BY id`,
    );
    return rows.map((row) => row.payload);
  }

  it('sends a terminate consumed by the other instance on the next sweep of the one holding the socket', async () => {
    const device = await startInstances(100);

    const stored = Date.now();
    await otherBus.deliver(ROUTING_KEY.ThreatsDetected, {
      commandId: COMMAND,
      scanId: SCAN,
      endpointUuid: ENDPOINT,
      hashes: [HASH],
    });

    expect(await device.next()).toEqual({
      type: 'terminate',
      commandId: COMMAND,
      scanId: SCAN,
      hashes: [HASH],
    });
    // Only the holder's sweep can send it this soon: hello is past and a resend waits 60 s.
    expect(Date.now() - stored).toBeLessThan(2_000);
  });

  it('sends a terminate consumed by the other instance once the commands.pending hint reaches the one holding the socket', async () => {
    const device = await startInstances(60_000);
    await otherBus.deliver(ROUTING_KEY.ThreatsDetected, {
      commandId: COMMAND,
      scanId: SCAN,
      endpointUuid: ENDPOINT,
      hashes: [HASH],
    });
    expect(await pendingHints()).toEqual([{ endpointUuid: ENDPOINT }]);

    // Every instance gets the broadcast, the one that stored the command included.
    await otherBus.deliver(ROUTING_KEY.CommandsPending, { endpointUuid: ENDPOINT });
    await holderBus.deliver(ROUTING_KEY.CommandsPending, { endpointUuid: ENDPOINT });
    await holderBus.deliver(ROUTING_KEY.CommandsPending, { endpointUuid: ENDPOINT });

    expect(await device.next()).toEqual({
      type: 'terminate',
      commandId: COMMAND,
      scanId: SCAN,
      hashes: [HASH],
    });
    await vi.waitFor(async () => {
      const { rows } = await db.query<{ send_count: number }>(
        'SELECT send_count FROM commander.commands WHERE id = $1',
        [COMMAND],
      );
      expect(rows[0].send_count).toBe(1);
    });
  });

  it('announces a terminate once when its message is redelivered', async () => {
    await startInstances(60_000);
    const threats = { commandId: COMMAND, scanId: SCAN, endpointUuid: ENDPOINT, hashes: [HASH] };

    await otherBus.deliver(ROUTING_KEY.ThreatsDetected, threats);
    await otherBus.deliver(ROUTING_KEY.ThreatsDetected, threats, 1);

    expect(await pendingHints()).toEqual([{ endpointUuid: ENDPOINT }]);
  });
});
