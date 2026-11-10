import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { tcpCommanderConfig } from './config/tcp-commander.config.js';
import { ConnectionsModule } from './connections/connections.module.js';
import { HealthModule } from './health/health.module.js';
import { ScanRequestsModule } from './scan-requests/scan-requests.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [tcpCommanderConfig] }),
    HealthModule,
    ConnectionsModule,
    ScanRequestsModule,
  ],
})
export class AppModule {}
