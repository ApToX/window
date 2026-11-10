import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ROUTING_KEY } from '@window/contracts';
import { MessageBus } from '@window/messaging';
import { CommandsRepository } from '../commands/commands.repository.js';
import { EndpointConnectionsService } from './endpoint-connections.service.js';

/**
 * Turns events into commands and closes answered ones.
 *
 * A command is stored before the message is acknowledged; it is delivered right away when this
 * instance holds the endpoint's connection, otherwise by the instance that does (its sweep) or
 * when the endpoint reconnects. Endpoints answer `scan` over REST, so a report carrying a
 * `commandId` closes its command here.
 */
@Injectable()
export class CommandEventsConsumer implements OnModuleInit {
  constructor(
    private readonly bus: MessageBus,
    private readonly commands: CommandsRepository,
    private readonly connections: EndpointConnectionsService,
  ) {}

  onModuleInit(): void {
    this.bus.on(ROUTING_KEY.ThreatsDetected, async (event) => {
      await this.commands.save({
        id: event.commandId,
        endpointUuid: event.endpointUuid,
        type: 'terminate',
        scanId: event.scanId,
        hashes: event.hashes,
      });
      await this.deliver(event.endpointUuid);
    });

    this.bus.on(ROUTING_KEY.ScanReceived, async (event) => {
      if (event.commandId) {
        await this.commands.complete(event.commandId, event.endpointUuid);
      }
    });
  }

  private async deliver(endpointUuid: string): Promise<void> {
    if (this.connections.isConnected(endpointUuid)) {
      await this.connections.deliverPending(endpointUuid);
    }
  }
}
