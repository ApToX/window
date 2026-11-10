import { ROUTING_KEY } from '@window/contracts';
import { type MessageBus, type MessageHandler, NonRetryableError } from '@window/messaging';
import { ConnectionEventsConsumer } from './connection-events.consumer.js';
import type { ConnectionsService } from './connections.service.js';

const delivery = { routingKey: '', attempt: 0 };

describe('ConnectionEventsConsumer', () => {
  let handlers: Map<string, MessageHandler>;
  let connections: { [K in 'connected' | 'disconnected' | 'present']: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    handlers = new Map();
    const bus = { on: (key: string, handler: MessageHandler) => handlers.set(key, handler) };
    connections = {
      connected: vi.fn().mockResolvedValue(undefined),
      disconnected: vi.fn().mockResolvedValue(undefined),
      present: vi.fn().mockResolvedValue(undefined),
    };
    new ConnectionEventsConsumer(
      bus as unknown as MessageBus,
      connections as unknown as ConnectionsService,
    ).onModuleInit();
  });

  it.each([
    [ROUTING_KEY.EndpointConnected, 'connected'],
    [ROUTING_KEY.EndpointDisconnected, 'disconnected'],
    [ROUTING_KEY.ConnectionsPresent, 'present'],
  ] as const)('applies %s', async (routingKey, method) => {
    const event = { endpointUuid: 'e' };

    await handlers.get(routingKey)!(event, delivery);

    expect(connections[method]).toHaveBeenCalledWith(event);
  });

  it('parks an event the database rejects as invalid instead of retrying it', async () => {
    connections.connected.mockRejectedValue(
      Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' }),
    );

    await expect(handlers.get(ROUTING_KEY.EndpointConnected)!({}, delivery)).rejects.toBeInstanceOf(
      NonRetryableError,
    );
  });

  it('lets other failures be retried', async () => {
    connections.present.mockRejectedValue(new Error('connection terminated'));

    const failure = handlers.get(ROUTING_KEY.ConnectionsPresent)!({}, delivery);

    await expect(failure).rejects.toThrow('connection terminated');
    await expect(failure).rejects.not.toBeInstanceOf(NonRetryableError);
  });
});
