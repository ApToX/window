import { Module } from '@nestjs/common';
import { MaliciousHashesModule } from '../malicious-hashes/malicious-hashes.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';
import { ScanAnalysisConsumer } from './scan-analysis.consumer.js';

/** Gives verdicts for persisted scans. */
@Module({
  imports: [MessagingModule, MaliciousHashesModule],
  providers: [ScanAnalysisConsumer],
})
export class AnalysisModule {}
