import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { gatewayConfig, type GatewayConfig } from './config/gateway.config.js';
import { EndpointsModule } from './endpoints/endpoints.module.js';
import { HealthModule } from './health/health.module.js';
import { MaliciousHashesModule } from './malicious-hashes/malicious-hashes.module.js';
import { throttlerOptions } from './rate-limit/rate-limit.js';
import { ScanResultsModule } from './scan-results/scan-results.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [gatewayConfig] }),
    ThrottlerModule.forRootAsync({
      inject: [gatewayConfig.KEY],
      useFactory: (config: GatewayConfig) => throttlerOptions(config),
    }),
    HealthModule,
    ScanResultsModule,
    EndpointsModule,
    MaliciousHashesModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
