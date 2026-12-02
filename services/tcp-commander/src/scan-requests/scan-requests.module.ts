import { Module } from '@nestjs/common';
import { CommandsModule } from '../commands/commands.module.js';
import { ConnectionsModule } from '../connections/connections.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';
import { ScanRequestsController } from './scan-requests.controller.js';
import { ScanRequestsService } from './scan-requests.service.js';

/** Scan commands requested from the UI. */
@Module({
  imports: [CommandsModule, ConnectionsModule, MessagingModule],
  controllers: [ScanRequestsController],
  providers: [ScanRequestsService],
})
export class ScanRequestsModule {}
