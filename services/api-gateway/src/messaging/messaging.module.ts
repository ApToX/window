import { Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import { MessageBus } from '@window/messaging';
import { gatewayConfig, type GatewayConfig } from '../config/gateway.config.js';
import { EventPublisher } from './event-publisher.service.js';

/** Publish-only RabbitMQ connection; the gateway consumes no queue. */
@Module({
  providers: [
    {
      provide: MessageBus,
      inject: [gatewayConfig.KEY],
      useFactory: (config: GatewayConfig) =>
        new MessageBus({
          url: config.rabbitmqUrl,
          publishTimeoutMs: config.publishTimeoutMs,
          logger: new Logger(MessageBus.name),
        }),
    },
    EventPublisher,
  ],
  exports: [EventPublisher, MessageBus],
})
export class MessagingModule implements OnApplicationBootstrap {
  constructor(private readonly bus: MessageBus) {}

  /** Declares the topology before the HTTP server accepts the first report. */
  async onApplicationBootstrap(): Promise<void> {
    await this.bus.start();
  }
}
