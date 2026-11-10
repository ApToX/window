import { Injectable } from '@nestjs/common';
import type { ScanCommandResult } from '@window/contracts';
import { OutboxRelay } from '@window/database';
import { CommandsRepository } from '../commands/commands.repository.js';
import { EndpointConnectionsService } from '../connections/endpoint-connections.service.js';

/**
 * On-demand scans. The command is stored before answering, so it is never lost: it goes out now
 * when this instance holds the endpoint's connection, otherwise with the next sweep of the
 * instance that does, or when the endpoint connects. Repeated requests share one open command.
 */
@Injectable()
export class ScanRequestsService {
  constructor(
    private readonly commands: CommandsRepository,
    private readonly connections: EndpointConnectionsService,
    private readonly relay: OutboxRelay,
  ) {}

  async request(endpointUuid: string): Promise<ScanCommandResult> {
    const result = await this.commands.requestScan(endpointUuid);
    if (result.alreadyPending) {
      return result;
    }
    // Publishes `scan.requested` now instead of on the relay's next poll.
    this.relay.nudge();
    if (this.connections.isConnected(endpointUuid)) {
      await this.connections.deliverPending(endpointUuid);
    }
    return result;
  }
}
