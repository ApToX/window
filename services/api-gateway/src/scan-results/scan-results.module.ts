import { Module } from '@nestjs/common';
import { MessagingModule } from '../messaging/messaging.module.js';
import { ScanResultsController } from './scan-results.controller.js';

/** REST ingestion of endpoint scan results. */
@Module({
  imports: [MessagingModule],
  controllers: [ScanResultsController],
})
export class ScanResultsModule {}
