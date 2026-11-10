import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';
import { MaliciousHashesController } from './malicious-hashes.controller.js';
import { MaliciousHashesService } from './malicious-hashes.service.js';

/** The dynamic known-malicious list: storage, CRUD API and the in-memory cache. */
@Module({
  imports: [DatabaseModule, MessagingModule],
  controllers: [MaliciousHashesController],
  providers: [MaliciousHashesService],
  exports: [MaliciousHashesService],
})
export class MaliciousHashesModule {}
