import { Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import { QUEUE } from '@window/contracts';
import { MessageBus } from '@window/messaging';
import { tcpCommanderConfig, type TcpCommanderConfig } from '../config/tcp-commander.config.js';

/**
 * RabbitMQ connection. Handlers register in `onModuleInit`; consuming starts in
 * `onApplicationBootstrap`, which Nest calls only after every `onModuleInit` has run.
 */
@Module({
  providers: [
    {
      provide: MessageBus,
      inject: [tcpCommanderConfig.KEY],
      useFactory: (config: TcpCommanderConfig) =>
        new MessageBus({
          url: config.rabbitmqUrl,
          queue: QUEUE.TcpCommander,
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
