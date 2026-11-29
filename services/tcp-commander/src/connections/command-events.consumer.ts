import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ROUTING_KEY, type ScanReceivedEvent, type ThreatsDetectedEvent } from '@window/contracts';
import { OutboxRelay } from '@window/database';
import { MessageBus } from '@window/messaging';
import { CommandsRepository } from '../commands/commands.repository.js';
import { parkOnPermanentDbError } from '../messaging/permanent-errors.js';
import { EndpointConnectionsService } from './endpoint-connections.service.js';

/**
 * Turns events into commands and closes answered ones.
 *
 * A command is stored before the message is acknowledged; it is delivered right away when this
 * instance holds the endpoint's connection, otherwise by the instance that does when the
 * `commands.pending` broadcast reaches it (or on its sweep), or when the endpoint reconnects.
 * Endpoints answer `scan` over REST, so a report carrying a `commandId` closes its command here.
 */
@Injectable()
export class CommandEventsConsumer implements OnModuleInit {
  constructor(
    private readonly bus: MessageBus,
    private readonly commands: CommandsRepository,
    private readonly connections: EndpointConnectionsService,
    private readonly relay: OutboxRelay,
  ) {}

  onModuleInit(): void {
    this.bus.on(ROUTING_KEY.ThreatsDetected, (event) =>
      parkOnPermanentDbError(() => this.onThreatsDetected(event)),
    );
    this.bus.on(ROUTING_KEY.ScanReceived, (event) =>
      parkOnPermanentDbError(() => this.onScanReceived(event)),
    );
    // Every instance gets it; only the one holding the endpoint's connection sends anything.
    this.bus.onBroadcast(ROUTING_KEY.CommandsPending, (event) =>
      this.connections.deliverPending(event.endpointUuid),
    );
  }

  private async onThreatsDetected(event: ThreatsDetectedEvent): Promise<void> {
    await this.commands.saveCommand({
      id: event.commandId,
      endpointUuid: event.endpointUuid,
      type: 'terminate',
      scanId: event.scanId,
      hashes: event.hashes,
    });
    // Publishes `commands.pending` now instead of on the relay's next poll.
    this.relay.nudge();
    this.connections.deliverPending(event.endpointUuid);
  }

  private async onScanReceived(event: ScanReceivedEvent): Promise<void> {
    // A report the endpoint sent on its own schedule answers no command.
    if (!event.commandId) {
      return;
    }
    await this.commands.completeCommand(event.commandId, event.endpointUuid, 'scan');
  }
}
