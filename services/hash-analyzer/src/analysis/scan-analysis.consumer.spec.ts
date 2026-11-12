import { QUEUE, ROUTING_KEY, type ScanPersistedEvent } from '@window/contracts';
import { FakeMessageBus } from '@window/messaging/testing';
import { ScanAnalysisConsumer } from './scan-analysis.consumer.js';
import type { MaliciousHashesService } from '../malicious-hashes/malicious-hashes.service.js';

const BAD = 'b'.repeat(32);
const GOOD = 'a'.repeat(32);
const scan: ScanPersistedEvent = {
  scanId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f',
  endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
  hashes: [BAD, GOOD],
};

describe('ScanAnalysisConsumer', () => {
  let bus: FakeMessageBus;

  beforeEach(() => {
    bus = new FakeMessageBus(QUEUE.HashAnalyzer);
    const hashes = {
      filterMalicious: (list: string[]) => list.filter((hash) => hash === BAD),
    } as unknown as MaliciousHashesService;
    new ScanAnalysisConsumer(bus.asBus(), hashes).onModuleInit();
  });

  it('publishes the verdicts of a persisted scan', async () => {
    await bus.deliver(ROUTING_KEY.ScanPersisted, scan);

    expect(bus.published).toEqual([
      {
        routingKey: ROUTING_KEY.ScanAnalyzed,
        payload: { scanId: scan.scanId, endpointUuid: scan.endpointUuid, maliciousHashes: [BAD] },
        options: { messageId: `analyzed:${scan.scanId}` },
      },
    ]);
  });

  it('publishes empty verdicts for a scan without hashes, so the scan is still marked analyzed', async () => {
    await bus.deliver(ROUTING_KEY.ScanPersisted, { ...scan, hashes: [] });

    expect(bus.payloads(ROUTING_KEY.ScanAnalyzed)).toEqual([
      { scanId: scan.scanId, endpointUuid: scan.endpointUuid, maliciousHashes: [] },
    ]);
  });

  it('fails the delivery when the verdicts are not confirmed, so the scan is retried', async () => {
    vi.spyOn(bus, 'publish').mockRejectedValue(new Error('publish timeout'));

    await expect(bus.deliver(ROUTING_KEY.ScanPersisted, scan)).rejects.toThrow('publish timeout');
  });
});
