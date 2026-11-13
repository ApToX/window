import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import amqp, { type AmqpConnectionManager, type ChannelWrapper } from 'amqp-connection-manager';
import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import {
  BROADCAST_KEYS,
  EVENT_SCHEMAS,
  EXCHANGE,
  type EventMap,
  type Queue,
  type RoutingKey,
  SUBSCRIPTIONS,
} from '@window/contracts';
import {
  type BusLogger,
  type DeliveryChannel,
  Dispatcher,
  type MessageHandler,
  NonRetryableError,
  RETRY_COUNT_HEADER,
} from './dispatcher.js';
import { declareTopology, retryQueue } from './topology.js';

export interface MessageBusOptions {
  url: string;
  /** Work queue this service consumes; omit for a publish-only service. */
  queue?: Queue;
  /** Unacknowledged messages one instance holds at a time. */
  prefetch?: number;
  /** Retries before a failing message is parked. */
  maxRetries?: number;
  /**
   * Recognises failures that mean a dependency is down (e.g. `isDbUnavailable`), not that the
   * message is bad. Those are retried every 5 s without counting toward `maxRetries`, so an outage
   * of any length parks nothing.
   */
  isTransient?: (error: unknown) => boolean;
  /** How long a publish may wait for the broker's confirm before it fails. */
  publishTimeoutMs?: number;
  logger?: BusLogger;
}

export interface PublishOptions {
  /** Stable id so consumers and logs can recognise a redelivered message. */
  messageId?: string;
}

/**
 * Connection to RabbitMQ for one service instance.
 *
 * Publishing waits for the broker's confirm, so a resolved `publish` means the message is on disk.
 * Consuming acknowledges by hand through the `Dispatcher`, retrying and parking failures.
 * Reconnection, re-declaring topology and resuming consumers are handled by amqp-connection-manager.
 */
export class MessageBus {
  private connection?: AmqpConnectionManager;
  private publisher?: ChannelWrapper;
  private consumer?: ChannelWrapper;
  private readonly handlers = new Map<string, MessageHandler>();
  private readonly broadcastHandlers = new Map<string, MessageHandler>();
  private readonly logger: BusLogger;

  constructor(private readonly options: MessageBusOptions) {
    this.logger = options.logger ?? console;
  }

  /** Registers the handler of one routing key on this service's work queue. Call before `start`. */
  on<K extends RoutingKey>(routingKey: K, handler: MessageHandler<EventMap[K]>): void {
    assertSubscribed(this.options.queue, routingKey);
    this.handlers.set(routingKey, validated(routingKey, handler));
  }

  /** Registers a handler every instance receives (not competing); for cache invalidation. */
  onBroadcast<K extends RoutingKey>(routingKey: K, handler: MessageHandler<EventMap[K]>): void {
    assertBroadcast(routingKey);
    this.broadcastHandlers.set(routingKey, validated(routingKey, handler));
  }

  /** Connects, declares the topology and starts consuming. Resolves once the broker is reachable. */
  async start(): Promise<void> {
    const connection = amqp.connect([this.options.url], {
      heartbeatIntervalInSeconds: 15,
      // Defaults to the heartbeat interval, which kept every service down 15 s after a broker blip.
      reconnectTimeInSeconds: 2,
    });
    connection.on('connect', () => this.logger.log('Connected to RabbitMQ'));
    connection.on('disconnect', ({ err }) =>
      this.logger.warn(`Disconnected from RabbitMQ: ${err?.message ?? 'unknown reason'}`),
    );
    this.connection = connection;

    this.publisher = connection.createChannel({
      confirm: true,
      publishTimeout: this.options.publishTimeoutMs ?? 5_000,
      setup: (channel: ConfirmChannel) => declareTopology(channel, SUBSCRIPTIONS),
    });
    await this.publisher.waitForConnect();

    if (this.handlers.size > 0 || this.broadcastHandlers.size > 0) {
      await this.startConsuming(connection);
    }
  }

  /** Publishes and resolves once the broker confirmed the message; rejects on timeout. */
  async publish<K extends RoutingKey>(
    routingKey: K,
    payload: EventMap[K],
    options: PublishOptions = {},
  ): Promise<void> {
    await this.publishRaw(routingKey, payload, options);
  }

  /** Untyped `publish`, for relaying payloads already validated when they were stored (outbox). */
  async publishRaw(
    routingKey: string,
    payload: unknown,
    options: PublishOptions = {},
  ): Promise<void> {
    if (!this.publisher) {
      throw new Error('MessageBus.start() has not been called');
    }

    const broadcast = (BROADCAST_KEYS as readonly string[]).includes(routingKey);
    await this.publisher.publish(
      broadcast ? EXCHANGE.Broadcast : EXCHANGE.Events,
      routingKey,
      Buffer.from(JSON.stringify(payload)),
      {
        // Broadcasts are hints; losing one only delays a periodic cache refresh.
        persistent: !broadcast,
        contentType: 'application/json',
        type: routingKey,
        messageId: options.messageId ?? randomUUID(),
        timestamp: Math.floor(Date.now() / 1000),
      },
    );
  }

  /** True while the connection to RabbitMQ is up; for readiness checks. */
  isConnected(): boolean {
    return this.connection?.isConnected() ?? false;
  }

  async close(): Promise<void> {
    await this.consumer?.close();
    await this.publisher?.close();
    await this.connection?.close();
  }

  /** Lets Nest close the connection on shutdown when the bus is registered as a provider. */
  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  private async startConsuming(connection: AmqpConnectionManager): Promise<void> {
    const consumer = connection.createChannel({ confirm: false });
    this.consumer = consumer;

    const delivery: DeliveryChannel = {
      ack: (message) => consumer.ack(message),
      nack: (message, allUpTo, requeue) => consumer.nack(message, allUpTo, requeue),
      retry: (message, attempt) => this.sendToRetry(message, attempt),
    };
    const prefetch = this.options.prefetch ?? 20;

    if (this.options.queue && this.handlers.size > 0) {
      const dispatcher = new Dispatcher(
        delivery,
        this.handlers,
        this.options.maxRetries ?? 10,
        this.logger,
        this.options.isTransient,
      );
      await consumer.consume(this.options.queue, (message) => void dispatcher.dispatch(message), {
        prefetch,
      });
    }

    if (this.broadcastHandlers.size > 0) {
      // One exclusive queue per instance, so every instance sees every broadcast.
      const queue = `${EXCHANGE.Broadcast}.${this.options.queue ?? 'publisher'}.${hostname()}.${randomUUID().slice(0, 8)}`;
      await consumer.addSetup(async (channel: ConfirmChannel) => {
        await channel.assertQueue(queue, { exclusive: true, autoDelete: true, durable: false });
        for (const routingKey of this.broadcastHandlers.keys()) {
          await channel.bindQueue(queue, EXCHANGE.Broadcast, routingKey);
        }
      });
      // Broadcast handlers are never retried: a failed hint is dropped and logged.
      const dispatcher = new Dispatcher(delivery, this.broadcastHandlers, 0, this.logger);
      await consumer.consume(queue, (message) => void dispatcher.dispatch(message), { prefetch });
    }
  }

  private async sendToRetry(message: ConsumeMessage, attempt: number): Promise<void> {
    if (!this.publisher || !this.options.queue) {
      throw new Error('Retry requires a started bus with a work queue');
    }

    const { properties } = message;
    await this.publisher.sendToQueue(retryQueue(this.options.queue), message.content, {
      persistent: true,
      contentType: properties.contentType,
      type: properties.type,
      messageId: properties.messageId,
      timestamp: properties.timestamp,
      headers: { ...properties.headers, [RETRY_COUNT_HEADER]: attempt },
    });
  }
}

/** Throws unless `SUBSCRIPTIONS` binds the queue to the routing key. */
export function assertSubscribed(queue: Queue | undefined, routingKey: RoutingKey): void {
  if (!queue || !SUBSCRIPTIONS[queue].includes(routingKey)) {
    throw new Error(`${queue ?? 'This service'} is not subscribed to ${routingKey}`);
  }
}

export function assertBroadcast(routingKey: RoutingKey): void {
  if (!BROADCAST_KEYS.includes(routingKey)) {
    throw new Error(`${routingKey} is not a broadcast routing key`);
  }
}

/**
 * Checks the payload against its routing key's schema before the handler runs. A payload that
 * does not match never will, so it is parked at once instead of retried.
 */
export function validated<K extends RoutingKey>(
  routingKey: K,
  handler: MessageHandler<EventMap[K]>,
): MessageHandler {
  const schema = EVENT_SCHEMAS[routingKey];
  return (payload, meta) => {
    const result = schema.safeParse(payload);
    if (!result.success) {
      const problems = result.error.issues.map((issue) => [...issue.path, issue.message].join(' '));
      throw new NonRetryableError(`invalid ${routingKey} payload: ${problems.join('; ')}`);
    }
    return handler(result.data as EventMap[K], meta);
  };
}
