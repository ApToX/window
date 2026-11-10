import { Module } from '@nestjs/common';
import { CommandsModule } from '../commands/commands.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';
import { CommandEventsConsumer } from './command-events.consumer.js';
import { EndpointConnectionsService } from './endpoint-connections.service.js';

/** The TCP server endpoint devices stay connected to, and the events that become commands. */
@Module({
  imports: [MessagingModule, CommandsModule],
  providers: [EndpointConnectionsService, CommandEventsConsumer],
  exports: [EndpointConnectionsService],
})
export class ConnectionsModule {}
