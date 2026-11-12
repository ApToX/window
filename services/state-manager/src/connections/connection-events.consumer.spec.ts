import {
  type ConnectionsPresentEvent,
  type EndpointConnectedEvent,
  type EndpointDisconnectedEvent,
  QUEUE,
  ROUTING_KEY,
} from '@window/contracts';
import { NonRetryableError } from '@window/messaging';
import { FakeMessageBus } from '@window/messaging/testing';
import { ConnectionEventsConsumer } from './connection-events.consumer.js';
import type { ConnectionsService } from './connections.service.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const CONNECTION = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const AT = '2026-11-02T10:00:00.000Z';
const UNTIL = '2026-11-02T10:01:30.000Z';

const connected: EndpointConnectedEvent = {
  endpointUuid: ENDPOINT,
  connectionId: CONNECTION,
  connectedAt: AT,
  connectedUntil: UNTIL,
};
const disconnected: EndpointDisconnectedEvent = {
  endpointUuid: ENDPOINT,
  connectionId: CONNECTION,
  disconnectedAt: AT,
};
const present: ConnectionsPresentEvent = {
  at: AT,
  connectedUntil: UNTIL,
  connections: [{ endpointUuid: ENDPOINT, connectionId: CONNECTION }],
};

describe('ConnectionEventsConsumer', () => {
  let bus: FakeMessageBus;
  let connections: { [K in 'connected' | 'disconnected' | 'present']: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    bus = new FakeMessageBus(QUEUE.StateManager);
    connections = {
      connected: vi.fn().mockResolvedValue(undefined),
      disconnected: vi.fn().mockResolvedValue(undefined),
      present: vi.fn().mockResolvedValue(undefined),
    };
    new ConnectionEventsConsumer(
      bus.asBus(),
      connections as unknown as ConnectionsService,
    ).onModuleInit();
  });

  it('applies endpoint.connected', async () => {
    await bus.deliver(ROUTING_KEY.EndpointConnected, connected);
    expect(connections.connected).toHaveBeenCalledWith(connected);
  });

  it('applies endpoint.disconnected', async () => {
    await bus.deliver(ROUTING_KEY.EndpointDisconnected, disconnected);
    expect(connections.disconnected).toHaveBeenCalledWith(disconnected);
  });

  it('applies connections.present', async () => {
    await bus.deliver(ROUTING_KEY.ConnectionsPresent, present);
    expect(connections.present).toHaveBeenCalledWith(present);
  });

  it('parks an event the database rejects as invalid instead of retrying it', async () => {
    connections.connected.mockRejectedValue(
      Object.assign(new Error('value too long for type'), { code: '22001' }),
    );

    await expect(bus.deliver(ROUTING_KEY.EndpointConnected, connected)).rejects.toBeInstanceOf(
      NonRetryableError,
    );
  });

  it('lets other failures be retried', async () => {
    connections.present.mockRejectedValue(new Error('connection terminated'));

    const failure = bus.deliver(ROUTING_KEY.ConnectionsPresent, present);

    await expect(failure).rejects.toThrow('connection terminated');
    await expect(failure).rejects.not.toBeInstanceOf(NonRetryableError);
  });
});
