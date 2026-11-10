import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ROUTING_KEY } from '@window/contracts';
import { OutboxRelay } from '@window/database';
import { MessageBus } from '@window/messaging';
import { parkOnPermanentDbError } from '../messaging/permanent-errors.js';
import { ScansService } from './scans.service.js';

/** Subscribes state-manager to its events; the bus acknowledges once a handler resolves. */
@Injectable()
export class ScanEventsConsumer implements OnModuleInit {
  constructor(
    private readonly bus: MessageBus,
    private readonly scans: ScansService,
    private readonly relay: OutboxRelay,
  ) {}

  onModuleInit(): void {
    this.bus.on(ROUTING_KEY.ScanReceived, (event) =>
      this.handle(() => this.scans.recordScan(event)),
    );
    this.bus.on(ROUTING_KEY.ScanRequested, (event) =>
      this.handle(async () => {
        await this.scans.recordScanRequest(event);
        return false;
      }),
    );
    this.bus.on(ROUTING_KEY.ScanAnalyzed, (event) =>
      this.handle(() => this.scans.recordVerdicts(event)),
    );
    this.bus.on(ROUTING_KEY.EliminationReported, (event) =>
      this.handle(async () => {
        await this.scans.recordElimination(event);
        return false;
      }),
    );
  }

  /** Publishes freshly written outbox rows right away instead of waiting for the next poll. */
  private async handle(work: () => Promise<boolean>): Promise<void> {
    if (await parkOnPermanentDbError(work)) {
      this.relay.nudge();
    }
  }
}
