import {
  CommunicationType,
  EliminationStatus,
  type EliminationReportedEvent,
  QUEUE,
  ROUTING_KEY,
  type ScanReceivedEvent,
  type ScanRequestedEvent,
} from '@window/contracts';
import type { OutboxRelay } from '@window/database';
import { FakeMessageBus } from '@window/messaging/testing';
import { ScanEventsConsumer } from './scan-events.consumer.js';
import type { ScansService } from './scans.service.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const SCAN = '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f';
const COMMAND = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const AT = '2026-11-02T10:00:00.000Z';

const received: ScanReceivedEvent = {
  scanId: SCAN,
  endpointUuid: ENDPOINT,
  hashes: [],
  nextExpectedAt: AT,
  communicationType: CommunicationType.Rest,
  receivedAt: AT,
};

describe('ScanEventsConsumer', () => {
  let bus: FakeMessageBus;
  let scans: {
    [K in 'recordScan' | 'recordScanRequest' | 'recordVerdicts' | 'recordElimination']: ReturnType<
      typeof vi.fn
    >;
  };
  let nudge: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    bus = new FakeMessageBus(QUEUE.StateManager);
    scans = {
      recordScan: vi.fn(),
      recordScanRequest: vi.fn().mockResolvedValue(undefined),
      recordVerdicts: vi.fn(),
      recordElimination: vi.fn().mockResolvedValue(undefined),
    };
    nudge = vi.fn();
    new ScanEventsConsumer(
      bus.asBus(),
      scans as unknown as ScansService,
      {
        nudge,
      } as unknown as OutboxRelay,
    ).onModuleInit();
  });

  it('publishes the outbox right away when a scan was stored', async () => {
    scans.recordScan.mockResolvedValue(true);

    await bus.deliver(ROUTING_KEY.ScanReceived, received);

    expect(nudge).toHaveBeenCalledOnce();
  });

  it('does not nudge the outbox for a redelivered scan', async () => {
    scans.recordScan.mockResolvedValue(false);

    await bus.deliver(ROUTING_KEY.ScanReceived, received);

    expect(nudge).not.toHaveBeenCalled();
  });

  it('applies elimination answers without publishing anything', async () => {
    const event: EliminationReportedEvent = {
      commandId: COMMAND,
      scanId: SCAN,
      endpointUuid: ENDPOINT,
      results: [{ hash: 'a'.repeat(32), status: EliminationStatus.Eliminated }],
      receivedAt: AT,
    };

    await bus.deliver(ROUTING_KEY.EliminationReported, event);

    expect(scans.recordElimination).toHaveBeenCalledWith(event);
    expect(nudge).not.toHaveBeenCalled();
  });

  it('records scan requests without publishing anything', async () => {
    const event: ScanRequestedEvent = {
      commandId: COMMAND,
      endpointUuid: ENDPOINT,
      requestedAt: AT,
    };

    await bus.deliver(ROUTING_KEY.ScanRequested, event);

    expect(scans.recordScanRequest).toHaveBeenCalledWith(event);
    expect(nudge).not.toHaveBeenCalled();
  });
});
