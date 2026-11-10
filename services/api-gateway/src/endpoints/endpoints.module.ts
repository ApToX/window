import { Module } from '@nestjs/common';
import { UpstreamModule } from '../upstream/upstream.module.js';
import { EndpointsController } from './endpoints.controller.js';

/** UI API for endpoints: reads from state-manager, on-demand scans queued by tcp-commander. */
@Module({
  imports: [UpstreamModule],
  controllers: [EndpointsController],
})
export class EndpointsModule {}
