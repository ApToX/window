import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';
import { ConnectionEventsConsumer } from './connection-events.consumer.js';
import { ConnectionsService } from './connections.service.js';

/** Which endpoints hold a TCP connection; connected endpoints are active. */
@Module({
  imports: [DatabaseModule, MessagingModule],
  providers: [ConnectionsService, ConnectionEventsConsumer],
})
export class ConnectionsModule {}
