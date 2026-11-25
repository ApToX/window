import { Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import { QUEUE } from '@window/contracts';
import { type Database, isDbUnavailable, OutboxRelay } from '@window/database';
import { MessageBus } from '@window/messaging';
import { stateManagerConfig, type StateManagerConfig } from '../config/state-manager.config.js';
import { DATABASE } from '../database/database.constants.js';
import { DatabaseModule } from '../database/database.module.js';
import { SCHEMA } from '../database/migrations.js';

/**
 * RabbitMQ connection and the transactional outbox relay.
 *
 * Consumers register their handlers in `onModuleInit`; this module starts consuming in
 * `onApplicationBootstrap`, which Nest calls only after every `onModuleInit` has run.
 *
 * The relay injects the bus, so on shutdown it finishes its last batch before the bus closes;
 * DatabaseModule closes after this module.
 */
@Module({
  imports: [DatabaseModule],
  providers: [
    {
      provide: MessageBus,
      inject: [stateManagerConfig.KEY],
      useFactory: (config: StateManagerConfig) =>
        new MessageBus({
          url: config.rabbitmqUrl,
          queue: QUEUE.StateManager,
          // Every handler writes to Postgres: an outage must delay messages, not park them.
          isDependencyOutage: isDbUnavailable,
          logger: new Logger(MessageBus.name),
        }),
    },
    {
      provide: OutboxRelay,
      inject: [DATABASE, MessageBus],
      useFactory: (db: Database, bus: MessageBus) =>
        new OutboxRelay(
          db,
          SCHEMA,
          (routingKey, payload, messageId) => bus.publishRaw(routingKey, payload, { messageId }),
          { logger: new Logger(OutboxRelay.name) },
        ),
    },
  ],
  exports: [MessageBus, OutboxRelay],
})
export class MessagingModule implements OnApplicationBootstrap {
  constructor(
    private readonly bus: MessageBus,
    private readonly relay: OutboxRelay,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.bus.start();
    this.relay.start();
  }
}
