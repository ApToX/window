import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  type EliminationReportedEvent,
  ROUTING_KEY,
  type ScanAnalyzedEvent,
  type ScanReceivedEvent,
  type ScanRequestedEvent,
} from '@window/contracts';
import { OutboxRelay } from '@window/database';
import { MessageBus } from '@window/messaging';
import { parkOnPermanentDbError } from '../messaging/permanent-errors.js';
import { ScansService } from './scans.service.js';

/**
 * Subscribes state-manager to the scan chain; the bus acknowledges once a handler resolves.
 *
 * After a write that may have added an outbox row, the relay is nudged so the next event is
 * published right away, without waiting for the relay's next poll.
 */
@Injectable()
export class ScanEventsConsumer implements OnModuleInit {
  constructor(
    private readonly bus: MessageBus,
    private readonly scans: ScansService,
    private readonly relay: OutboxRelay,
  ) {}

  onModuleInit(): void {
    this.bus.on(ROUTING_KEY.ScanReceived, (event) => this.onScanReceived(event));
    this.bus.on(ROUTING_KEY.ScanRequested, (event) => this.onScanRequested(event));
    this.bus.on(ROUTING_KEY.ScanAnalyzed, (event) => this.onScanAnalyzed(event));
    this.bus.on(ROUTING_KEY.EliminationReported, (event) => this.onEliminationReported(event));
  }

  private async onScanReceived(event: ScanReceivedEvent): Promise<void> {
    const isNewScan = await parkOnPermanentDbError(() => this.scans.recordScan(event));
    if (isNewScan) {
      this.relay.nudge();
    }
  }

  private async onScanRequested(event: ScanRequestedEvent): Promise<void> {
    await parkOnPermanentDbError(() => this.scans.recordScanRequest(event));
  }

  private async onScanAnalyzed(event: ScanAnalyzedEvent): Promise<void> {
    const areNewVerdicts = await parkOnPermanentDbError(() => this.scans.recordVerdicts(event));
    if (areNewVerdicts) {
      this.relay.nudge();
    }
  }

  private async onEliminationReported(event: EliminationReportedEvent): Promise<void> {
    await parkOnPermanentDbError(() => this.scans.recordElimination(event));
  }
}
