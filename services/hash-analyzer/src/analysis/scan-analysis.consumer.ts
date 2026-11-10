import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ROUTING_KEY } from '@window/contracts';
import { MessageBus } from '@window/messaging';
import { MaliciousHashesService } from '../malicious-hashes/malicious-hashes.service.js';

@Injectable()
export class ScanAnalysisConsumer implements OnModuleInit {
  constructor(
    private readonly bus: MessageBus,
    private readonly hashes: MaliciousHashesService,
  ) {}

  onModuleInit(): void {
    // Stateless: a redelivered scan yields the same verdicts, which state-manager de-duplicates.
    // The scan is acknowledged only after the verdicts are confirmed by the broker.
    this.bus.on(ROUTING_KEY.ScanPersisted, async (scan) => {
      await this.bus.publish(
        ROUTING_KEY.ScanAnalyzed,
        {
          scanId: scan.scanId,
          endpointUuid: scan.endpointUuid,
          maliciousHashes: this.hashes.filterMalicious(scan.hashes),
        },
        { messageId: `analyzed:${scan.scanId}` },
      );
    });
  }
}
