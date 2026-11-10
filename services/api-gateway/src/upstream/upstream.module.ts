import { Module } from '@nestjs/common';
import { UpstreamClient } from './upstream.client.js';

/** HTTP client for the internal APIs of state-manager and hash-analyzer. */
@Module({
  providers: [UpstreamClient],
  exports: [UpstreamClient],
})
export class UpstreamModule {}
