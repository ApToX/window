import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { gatewayConfig } from './config/gateway.config.js';
import { EndpointsModule } from './endpoints/endpoints.module.js';
import { HealthModule } from './health/health.module.js';
import { MaliciousHashesModule } from './malicious-hashes/malicious-hashes.module.js';
import { ScanResultsModule } from './scan-results/scan-results.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [gatewayConfig] }),
    HealthModule,
    ScanResultsModule,
    EndpointsModule,
    MaliciousHashesModule,
  ],
})
export class AppModule {}
