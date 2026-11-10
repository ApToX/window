import { CommunicationType, ROUTING_KEY } from '@window/contracts';
import type { MessageBus, MessageHandler } from '@window/messaging';
import type { CommandsRepository } from '../commands/commands.repository.js';
import { CommandEventsConsumer } from './command-events.consumer.js';
import type { EndpointConnectionsService } from './endpoint-connections.service.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const delivery = { routingKey: '', attempt: 0 };

describe('CommandEventsConsumer', () => {
  let handlers: Map<string, MessageHandler>;
  let commands: { save: ReturnType<typeof vi.fn>; complete: ReturnType<typeof vi.fn> };
  let connections: {
    isConnected: ReturnType<typeof vi.fn>;
    deliverPending: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    handlers = new Map();
    const bus = { on: (key: string, handler: MessageHandler) => handlers.set(key, handler) };
    commands = { save: vi.fn(), complete: vi.fn() };
    connections = { isConnected: vi.fn().mockReturnValue(false), deliverPending: vi.fn() };
    new CommandEventsConsumer(
      bus as unknown as MessageBus,
      commands as unknown as CommandsRepository,
      connections as unknown as EndpointConnectionsService,
    ).onModuleInit();
  });

  const report = {
    scanId: 's1',
    endpointUuid: ENDPOINT,
    hashes: [],
    nextExpectedAt: '2026-11-02T10:05:00Z',
    communicationType: CommunicationType.Rest,
    receivedAt: '2026-11-02T10:00:00Z',
  };

  it('stores a terminate command and sends it when the endpoint is connected here', async () => {
    connections.isConnected.mockReturnValue(true);

    await handlers.get(ROUTING_KEY.ThreatsDetected)!(
      { commandId: 'c1', scanId: 's1', endpointUuid: ENDPOINT, hashes: ['h'] },
      delivery,
    );

    expect(commands.save).toHaveBeenCalledWith({
      id: 'c1',
      endpointUuid: ENDPOINT,
      type: 'terminate',
      scanId: 's1',
      hashes: ['h'],
    });
    expect(connections.deliverPending).toHaveBeenCalledWith(ENDPOINT);
  });

  it('closes the scan command a report answers', async () => {
    await handlers.get(ROUTING_KEY.ScanReceived)!({ ...report, commandId: 'c2' }, delivery);

    expect(commands.complete).toHaveBeenCalledWith('c2', ENDPOINT);
  });

  it('ignores reports the endpoint sent on its own schedule', async () => {
    await handlers.get(ROUTING_KEY.ScanReceived)!(report, delivery);

    expect(commands.complete).not.toHaveBeenCalled();
  });
});
