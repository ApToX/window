import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ROUTING_KEY, type ScanPersistedEvent } from '@window/contracts';
import { MessageBus } from '@window/messaging';
import { MaliciousHashesService } from '../malicious-hashes/malicious-hashes.service.js';

/**
 * Gives verdicts for persisted scans. Stateless: a redelivered scan is judged against the list
 * as it is then, so its verdicts may differ if the list changed; state-manager keeps the first.
 */
@Injectable()
export class ScanAnalysisConsumer implements OnModuleInit {
  constructor(
    private readonly bus: MessageBus,
    private readonly maliciousHashes: MaliciousHashesService,
  ) {}

  onModuleInit(): void {
    this.bus.on(ROUTING_KEY.ScanPersisted, (scan) => this.onScanPersisted(scan));
  }

  /** The scan is acknowledged only after the broker confirms the verdicts. */
  private async onScanPersisted(scan: ScanPersistedEvent): Promise<void> {
    await this.bus.publish(
      ROUTING_KEY.ScanAnalyzed,
      {
        scanId: scan.scanId,
        endpointUuid: scan.endpointUuid,
        maliciousHashes: this.maliciousHashes.filterMalicious(scan.hashes),
      },
      { messageId: `analyzed:${scan.scanId}` },
    );
  }
}
