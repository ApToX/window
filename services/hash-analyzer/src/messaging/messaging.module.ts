import { Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import { QUEUE } from '@window/contracts';
import { MessageBus } from '@window/messaging';
import { hashAnalyzerConfig, type HashAnalyzerConfig } from '../config/hash-analyzer.config.js';

/**
 * RabbitMQ connection. Handlers register in `onModuleInit`; consuming starts in
 * `onApplicationBootstrap`, which Nest calls only after every `onModuleInit` has run.
 */
@Module({
  providers: [
    {
      provide: MessageBus,
      inject: [hashAnalyzerConfig.KEY],
      useFactory: (config: HashAnalyzerConfig) =>
        new MessageBus({
          url: config.rabbitmqUrl,
          queue: QUEUE.HashAnalyzer,
          logger: new Logger(MessageBus.name),
        }),
    },
  ],
  exports: [MessageBus],
})
export class MessagingModule implements OnApplicationBootstrap {
  constructor(private readonly bus: MessageBus) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.bus.start();
  }
}
