import { Module } from '@nestjs/common';
import { UpstreamModule } from '../upstream/upstream.module.js';
import { MaliciousHashesController } from './malicious-hashes.controller.js';

/** UI API for the known-malicious list, forwarded to hash-analyzer. */
@Module({
  imports: [UpstreamModule],
  controllers: [MaliciousHashesController],
})
export class MaliciousHashesModule {}
