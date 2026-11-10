import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AnalysisModule } from './analysis/analysis.module.js';
import { hashAnalyzerConfig } from './config/hash-analyzer.config.js';
import { HealthModule } from './health/health.module.js';
import { MaliciousHashesModule } from './malicious-hashes/malicious-hashes.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [hashAnalyzerConfig] }),
    HealthModule,
    MaliciousHashesModule,
    AnalysisModule,
  ],
})
export class AppModule {}
