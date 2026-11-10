import { ROUTING_KEY } from '@window/contracts';
import type { MessageBus, MessageHandler } from '@window/messaging';
import { ScanAnalysisConsumer } from './scan-analysis.consumer.js';
import type { MaliciousHashesService } from '../malicious-hashes/malicious-hashes.service.js';

describe('ScanAnalysisConsumer', () => {
  it('publishes the verdicts of a persisted scan', async () => {
    const handlers = new Map<string, MessageHandler>();
    const publish = vi.fn().mockResolvedValue(undefined);
    const bus = {
      on: (key: string, handler: MessageHandler) => handlers.set(key, handler),

      publish,
    } as unknown as MessageBus;
    const hashes = {
      filterMalicious: (list: string[]) => list.filter((hash) => hash.startsWith('bad')),
    } as unknown as MaliciousHashesService;

    new ScanAnalysisConsumer(bus, hashes).onModuleInit();
    await handlers.get(ROUTING_KEY.ScanPersisted)!(
      { scanId: 's-1', endpointUuid: 'e-1', hashes: ['bad1', 'good'] },
      { routingKey: ROUTING_KEY.ScanPersisted, attempt: 0 },
    );

    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.ScanAnalyzed,
      { scanId: 's-1', endpointUuid: 'e-1', maliciousHashes: ['bad1'] },
      { messageId: 'analyzed:s-1' },
    );
  });
});
