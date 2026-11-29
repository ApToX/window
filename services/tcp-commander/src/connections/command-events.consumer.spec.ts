import { CommunicationType, QUEUE, ROUTING_KEY, type ScanReceivedEvent } from '@window/contracts';
import type { OutboxRelay } from '@window/database';
import { NonRetryableError } from '@window/messaging';
import { FakeMessageBus } from '@window/messaging/testing';
import type { CommandsRepository } from '../commands/commands.repository.js';
import { CommandEventsConsumer } from './command-events.consumer.js';
import type { EndpointConnectionsService } from './endpoint-connections.service.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const SCAN = '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f';
const COMMAND = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const HASH = 'a'.repeat(32);

describe('CommandEventsConsumer', () => {
  let bus: FakeMessageBus;
  let commands: {
    saveCommand: ReturnType<typeof vi.fn>;
    completeCommand: ReturnType<typeof vi.fn>;
  };
  let connections: { deliverPending: ReturnType<typeof vi.fn> };
  let relay: { nudge: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    bus = new FakeMessageBus(QUEUE.TcpCommander);
    commands = { saveCommand: vi.fn(), completeCommand: vi.fn() };
    connections = { deliverPending: vi.fn() };
    relay = { nudge: vi.fn() };
    new CommandEventsConsumer(
      bus.asBus(),
      commands as unknown as CommandsRepository,
      connections as unknown as EndpointConnectionsService,
      relay as unknown as OutboxRelay,
    ).onModuleInit();
  });

  const report: ScanReceivedEvent = {
    scanId: SCAN,
    endpointUuid: ENDPOINT,
    hashes: [],
    nextExpectedAt: '2026-11-02T10:05:00.000Z',
    communicationType: CommunicationType.Rest,
    receivedAt: '2026-11-02T10:00:00.000Z',
  };

  it('stores a terminate command and hands it to the connections to send', async () => {
    await bus.deliver(ROUTING_KEY.ThreatsDetected, {
      commandId: COMMAND,
      scanId: SCAN,
      endpointUuid: ENDPOINT,
      hashes: [HASH],
    });

    expect(commands.saveCommand).toHaveBeenCalledWith({
      id: COMMAND,
      endpointUuid: ENDPOINT,
      type: 'terminate',
      scanId: SCAN,
      hashes: [HASH],
    });
    expect(relay.nudge).toHaveBeenCalled();
    expect(connections.deliverPending).toHaveBeenCalledWith(ENDPOINT);
  });

  it('hands the endpoint of a commands.pending hint to the connections to send', async () => {
    await bus.deliver(ROUTING_KEY.CommandsPending, { endpointUuid: ENDPOINT });

    expect(connections.deliverPending).toHaveBeenCalledWith(ENDPOINT);
  });

  it('closes the scan command a report answers', async () => {
    await bus.deliver(ROUTING_KEY.ScanReceived, { ...report, commandId: COMMAND });

    expect(commands.completeCommand).toHaveBeenCalledWith(COMMAND, ENDPOINT, 'scan');
  });

  it('ignores reports the endpoint sent on its own schedule', async () => {
    await bus.deliver(ROUTING_KEY.ScanReceived, report);

    expect(commands.completeCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['bad data', '22P02'],
    ['a constraint violation', '23505'],
  ])('parks a message whose write fails with %s instead of retrying it', async (_case, code) => {
    const permanent = Object.assign(new Error('permanent'), { code });
    commands.saveCommand.mockRejectedValue(permanent);
    commands.completeCommand.mockRejectedValue(permanent);

    await expect(
      bus.deliver(ROUTING_KEY.ThreatsDetected, {
        commandId: COMMAND,
        scanId: SCAN,
        endpointUuid: ENDPOINT,
        hashes: [HASH],
      }),
    ).rejects.toMatchObject({ name: NonRetryableError.name, cause: permanent });
    await expect(
      bus.deliver(ROUTING_KEY.ScanReceived, { ...report, commandId: COMMAND }),
    ).rejects.toBeInstanceOf(NonRetryableError);
  });

  it('lets an outage be retried', async () => {
    const outage = Object.assign(new Error('restarting'), { code: '57P01' });
    commands.saveCommand.mockRejectedValue(outage);

    await expect(
      bus.deliver(ROUTING_KEY.ThreatsDetected, {
        commandId: COMMAND,
        scanId: SCAN,
        endpointUuid: ENDPOINT,
        hashes: [HASH],
      }),
    ).rejects.toBe(outage);
  });
});
