import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { EndpointsController } from './endpoints.controller.js';
import { EndpointsService } from './endpoints.service.js';

/** Read side: the endpoint list and threat details served to api-gateway. */
@Module({
  imports: [DatabaseModule],
  controllers: [EndpointsController],
  providers: [EndpointsService],
})
export class EndpointsModule {}
