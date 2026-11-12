import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { hashAnalyzerConfig, type HashAnalyzerConfig } from './config/hash-analyzer.config.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();

  // Migrations run while the database provider resolves, the hash list loads in onModuleInit,
  // and consuming starts on bootstrap, so no scan is analysed against an empty list.
  await app.listen(app.get<HashAnalyzerConfig>(hashAnalyzerConfig.KEY).port);
}

void bootstrap();
