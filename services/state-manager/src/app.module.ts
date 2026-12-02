import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { stateManagerConfig } from './config/state-manager.config.js';
import { ConnectionsModule } from './connections/connections.module.js';
import { EndpointsModule } from './endpoints/endpoints.module.js';
import { HealthModule } from './health/health.module.js';
import { ScansModule } from './scans/scans.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [stateManagerConfig] }),
    HealthModule,
    ScansModule,
    ConnectionsModule,
    EndpointsModule,
  ],
})
export class AppModule {}
