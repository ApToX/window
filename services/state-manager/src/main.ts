import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { stateManagerConfig, type StateManagerConfig } from './config/state-manager.config.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );

  // Migrations run while the database provider resolves; consuming starts on bootstrap.
  await app.listen(app.get<StateManagerConfig>(stateManagerConfig.KEY).port);
}

void bootstrap();
