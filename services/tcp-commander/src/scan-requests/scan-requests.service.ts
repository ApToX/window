import { Injectable } from '@nestjs/common';
import type { ScanCommandResult } from '@window/contracts';
import { OutboxRelay } from '@window/database';
import { CommandsRepository } from '../commands/commands.repository.js';
import { EndpointConnectionsService } from '../connections/endpoint-connections.service.js';

/**
 * On-demand scans. The command is stored before answering, so it is never lost: it goes out now
 * when this instance holds the endpoint's connection, otherwise when the `commands.pending`
 * broadcast reaches the instance that does (or on its sweep), or when the endpoint connects.
 * Repeated requests share one open command.
 */
@Injectable()
export class ScanRequestsService {
  constructor(
    private readonly commands: CommandsRepository,
    private readonly connections: EndpointConnectionsService,
    private readonly relay: OutboxRelay,
  ) {}

  async requestScan(endpointUuid: string): Promise<ScanCommandResult> {
    const scanCommand = await this.commands.openScanCommand(endpointUuid);
    if (scanCommand.alreadyPending) {
      return scanCommand;
    }

    // Publishes `scan.requested` and `commands.pending` now instead of on the relay's next poll.
    this.relay.nudge();
    this.connections.deliverPending(endpointUuid);
    return scanCommand;
  }
}
