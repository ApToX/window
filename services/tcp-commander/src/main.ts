import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { tcpCommanderConfig, type TcpCommanderConfig } from './config/tcp-commander.config.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();

  // The bus starts before the TCP server opens (both on bootstrap, deepest module first),
  // so an endpoint can never report before Window can publish.
  await app.listen(app.get<TcpCommanderConfig>(tcpCommanderConfig.KEY).port);
}

void bootstrap();
