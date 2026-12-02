import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';
import { ScanEventsConsumer } from './scan-events.consumer.js';
import { ScansService } from './scans.service.js';

/** Write side: applies scan, verdict and elimination events. */
@Module({
  imports: [DatabaseModule, MessagingModule],
  providers: [ScansService, ScanEventsConsumer],
})
export class ScansModule {}
