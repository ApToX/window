import { ROUTING_KEY } from '@window/contracts';
import type { OutboxRelay } from '@window/database';
import type { MessageBus, MessageHandler } from '@window/messaging';
import { ScanEventsConsumer } from './scan-events.consumer.js';
import type { ScansService } from './scans.service.js';

const delivery = { routingKey: '', attempt: 0 };

describe('ScanEventsConsumer', () => {
  let handlers: Map<string, MessageHandler>;
  let scans: {
    [K in 'recordScan' | 'recordScanRequest' | 'recordVerdicts' | 'recordElimination']: ReturnType<
      typeof vi.fn
    >;
  };
  let nudge: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    handlers = new Map();
    const bus = { on: (key: string, handler: MessageHandler) => handlers.set(key, handler) };
    scans = {
      recordScan: vi.fn(),
      recordScanRequest: vi.fn().mockResolvedValue(undefined),
      recordVerdicts: vi.fn(),
      recordElimination: vi.fn().mockResolvedValue(undefined),
    };
    nudge = vi.fn();
    new ScanEventsConsumer(
      bus as unknown as MessageBus,
      scans as unknown as ScansService,
      { nudge } as unknown as OutboxRelay,
    ).onModuleInit();
  });

  it('publishes the outbox right away when a scan was stored', async () => {
    scans.recordScan.mockResolvedValue(true);

    await handlers.get(ROUTING_KEY.ScanReceived)!({ scanId: 's' }, delivery);

    expect(nudge).toHaveBeenCalledOnce();
  });

  it('does not nudge the outbox for a redelivered scan', async () => {
    scans.recordScan.mockResolvedValue(false);

    await handlers.get(ROUTING_KEY.ScanReceived)!({ scanId: 's' }, delivery);

    expect(nudge).not.toHaveBeenCalled();
  });

  it('applies elimination answers without publishing anything', async () => {
    const event = { commandId: 'c', results: [] };

    await handlers.get(ROUTING_KEY.EliminationReported)!(event, delivery);

    expect(scans.recordElimination).toHaveBeenCalledWith(event);
    expect(nudge).not.toHaveBeenCalled();
  });

  it('records scan requests without publishing anything', async () => {
    const event = { commandId: 'c', endpointUuid: 'e', requestedAt: 't' };

    await handlers.get(ROUTING_KEY.ScanRequested)!(event, delivery);

    expect(scans.recordScanRequest).toHaveBeenCalledWith(event);
    expect(nudge).not.toHaveBeenCalled();
  });
});
