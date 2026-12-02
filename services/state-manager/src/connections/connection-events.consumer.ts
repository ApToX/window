import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ROUTING_KEY } from '@window/contracts';
import { MessageBus } from '@window/messaging';
import { parkOnPermanentDbError } from '../messaging/permanent-errors.js';
import { ConnectionsService } from './connections.service.js';

/** Subscribes state-manager to tcp-commander's connection events. */
@Injectable()
export class ConnectionEventsConsumer implements OnModuleInit {
  constructor(
    private readonly bus: MessageBus,
    private readonly connections: ConnectionsService,
  ) {}

  onModuleInit(): void {
    this.bus.on(ROUTING_KEY.EndpointConnected, (event) =>
      parkOnPermanentDbError(() => this.connections.recordConnection(event)),
    );
    this.bus.on(ROUTING_KEY.EndpointDisconnected, (event) =>
      parkOnPermanentDbError(() => this.connections.recordDisconnection(event)),
    );
    this.bus.on(ROUTING_KEY.ConnectionsPresent, (event) =>
      parkOnPermanentDbError(() => this.connections.extendConnectionLeases(event)),
    );
  }
}
