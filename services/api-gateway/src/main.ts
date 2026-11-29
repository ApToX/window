import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { gatewayConfig, type GatewayConfig } from './config/gateway.config.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  const config = app.get<GatewayConfig>(gatewayConfig.KEY);

  app.enableShutdownHooks();
  configureApp(app, config);

  await app.listen(config.port);
}

void bootstrap();
