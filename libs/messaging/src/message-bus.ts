import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import amqp, { type AmqpConnectionManager, type ChannelWrapper } from 'amqp-connection-manager';
import type { Channel, ConfirmChannel, ConsumeMessage } from 'amqplib';
import {
  BROADCAST_KEYS,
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
  RETRY_COUNT_HEADER,
} from './dispatcher.js';
import {
  assertBroadcast,
  assertSubscribed,
  assertValidPayload,
  validated,
} from './registration.js';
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
  isDependencyOutage?: (error: unknown) => boolean;
  /** How long a publish may wait for the broker's confirm before it fails. */
  publishTimeoutMs?: number;
  logger?: BusLogger;
}

/** How long `close` waits for deliveries in flight; the broker redelivers what is left. */
const SHUTDOWN_DRAIN_MS = 5_000;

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
  private readonly dispatchers: Dispatcher[] = [];
  /** Channels not open and set up: before the first connect, and from a close to the next connect. */
  private readonly channelsDown = new Set<string>();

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
    connection.on('disconnect', ({ err }) => {
      this.logger.warn(`Disconnected from RabbitMQ: ${err?.message ?? 'unknown reason'}`);
    });
    this.connection = connection;

    try {
      this.publisher = connection.createChannel({
        confirm: true,
        publishTimeout: this.options.publishTimeoutMs ?? 5_000,
        setup: (channel: ConfirmChannel) => declareTopology(channel, SUBSCRIPTIONS),
      });
      await this.watch(this.publisher, 'publisher');
      await this.connected(this.publisher, 'publisher');

      const hasHandlers = this.handlers.size > 0 || this.broadcastHandlers.size > 0;
      if (!hasHandlers) {
        return;
      }

      const consumer = connection.createChannel({ confirm: false });
      this.consumer = consumer;
      const consumerName = `consumer of ${this.options.queue ?? 'broadcasts'}`;
      await this.watch(consumer, consumerName);
      // Listening before the consumers are added, which can already raise a setup error.
      const consumerReady = this.connected(consumer, consumerName);
      consumerReady.catch(() => {}); // awaited below; this only marks it handled meanwhile
      await this.consumeWorkQueue(consumer);
      await this.consumeBroadcasts(consumer);
      await consumerReady;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** Publishes and resolves once the broker confirmed the message; rejects on timeout. */
  async publish<K extends RoutingKey>(
    routingKey: K,
    payload: EventMap[K],
    options: PublishOptions = {},
  ): Promise<void> {
    // Its consumer would park it; failing here shows the bug to the producer instead.
    assertValidPayload(routingKey, payload);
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

    const isBroadcast = (BROADCAST_KEYS as readonly string[]).includes(routingKey);
    let exchange: string = EXCHANGE.Events;
    if (isBroadcast) {
      exchange = EXCHANGE.Broadcast;
    }

    await this.publisher.publish(exchange, routingKey, Buffer.from(JSON.stringify(payload)), {
      // Broadcasts are hints; losing one only delays a periodic cache refresh.
      persistent: !isBroadcast,
      contentType: 'application/json',
      type: routingKey,
      messageId: options.messageId ?? randomUUID(),
      timestamp: Math.floor(Date.now() / 1000),
    });
  }

  /** True while the connection to RabbitMQ and its channels are up; for readiness checks. */
  isConnected(): boolean {
    return (this.connection?.isConnected() ?? false) && this.channelsDown.size === 0;
  }

  /** Stops consuming, waits for deliveries in flight, then closes every channel and the connection. */
  async close(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    // One limit for both steps: cancelling hangs on a half-open connection until the heartbeat fails.
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), SHUTDOWN_DRAIN_MS);
    });
    try {
      if (await Promise.race([this.stopConsuming().then(() => false), timedOut])) {
        this.logger.warn('Closing with deliveries still in flight; the broker will redeliver them');
      }
    } finally {
      clearTimeout(timer);
      // Closes the channels too.
      await this.connection?.close();
    }
  }

  /** Lets Nest close the connection on shutdown when the bus is registered as a provider. */
  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  /** Competing consumption of this service's queue, with retries and parking. */
  private async consumeWorkQueue(consumer: ChannelWrapper): Promise<void> {
    const queue = this.options.queue;
    if (!queue || this.handlers.size === 0) {
      return;
    }

    const dispatcher = new Dispatcher(
      this.deliveryChannel(consumer),
      this.handlers,
      this.options.maxRetries ?? 10,
      this.logger,
      this.options.isDependencyOutage,
    );
    this.dispatchers.push(dispatcher);
    await consumer.consume(queue, (message) => void dispatcher.dispatch(message), {
      prefetch: this.prefetch(),
    });
  }

  /** One exclusive queue per instance, so every instance sees every broadcast. */
  private async consumeBroadcasts(consumer: ChannelWrapper): Promise<void> {
    if (this.broadcastHandlers.size === 0) {
      return;
    }

    const queue = this.broadcastQueueName();
    await consumer.addSetup(async (channel: ConfirmChannel) => {
      await channel.assertQueue(queue, { exclusive: true, autoDelete: true, durable: false });
      for (const routingKey of this.broadcastHandlers.keys()) {
        await channel.bindQueue(queue, EXCHANGE.Broadcast, routingKey);
      }
    });

    // Broadcast handlers are never retried (0 retries): a failed hint is dropped and logged.
    const dispatcher = new Dispatcher(
      this.deliveryChannel(consumer),
      this.broadcastHandlers,
      0,
      this.logger,
      undefined,
      true,
    );
    this.dispatchers.push(dispatcher);
    await consumer.consume(queue, (message) => void dispatcher.dispatch(message), {
      prefetch: this.prefetch(),
    });
  }

  private deliveryChannel(consumer: ChannelWrapper): DeliveryChannel {
    return {
      ack: (message) => consumer.ack(message),
      nack: (message, allUpTo, requeue) => consumer.nack(message, allUpTo, requeue),
      retry: (message, attempt) => this.sendToRetry(message, attempt),
    };
  }

  private async sendToRetry(message: ConsumeMessage, attempt: number): Promise<void> {
    if (!this.publisher || !this.options.queue) {
      throw new Error('Retry requires a started bus with a work queue');
    }

    const properties = message.properties;
    // The broker's own headers; on the copy they would only grow with every retry.
    const headers = Object.fromEntries(
      Object.entries(properties.headers ?? {}).filter(([name]) => !isBrokerHeader(name)),
    );
    await this.publisher.sendToQueue(retryQueue(this.options.queue), message.content, {
      persistent: true,
      contentType: properties.contentType,
      // The dispatcher falls back to the routing key, and the copy is routed by queue name.
      type: properties.type ?? message.fields.routingKey,
      messageId: properties.messageId,
      timestamp: properties.timestamp,
      headers: { ...headers, [RETRY_COUNT_HEADER]: attempt },
    });
  }

  /**
   * Logs the wrapper's errors (a failed setup, such as a queue declared with other arguments),
   * which would otherwise be unhandled 'error' events, and tracks for readiness whether its channel
   * is open and set up. A channel the broker closes needs no reopening here: amqplib escalates the
   * unhandled channel error to the connection, and amqp-connection-manager reconnects.
   */
  private async watch(wrapper: ChannelWrapper, name: string): Promise<void> {
    this.channelsDown.add(name);
    wrapper.on('error', (error: unknown) => {
      this.logger.error(`RabbitMQ ${name} channel failed: ${String(error)}`);
    });
    // Emitted once every setup ran and the consumers resumed on the new channel.
    wrapper.on('connect', () => this.channelsDown.delete(name));
    await wrapper.addSetup((channel: Channel) => {
      channel.once('close', () => this.channelsDown.add(name));
    });
  }

  /**
   * Waits for the wrapper's channel and fails on any setup error (a broker reply such as 406 for a
   * queue declared with other arguments, or a client-side throw, after which the library still
   * connects), except one caused by the connection dropping: the reconnect clears that.
   */
  private connected(wrapper: ChannelWrapper, name: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const fail = (error: unknown) => {
        if (!isCutOffByDisconnect(error)) {
          wrapper.off('error', fail);
          reject(new Error(`RabbitMQ ${name} channel setup failed: ${String(error)}`));
        }
      };
      wrapper.on('error', fail);
      wrapper.waitForConnect().then(() => {
        wrapper.off('error', fail);
        resolve();
      }, reject);
    });
  }

  /** Cancels the consumers, then waits for every delivery in flight to settle. */
  private async stopConsuming(): Promise<void> {
    try {
      await this.consumer?.cancelAll();
    } catch (error) {
      this.logger.warn(`Could not stop consuming cleanly: ${String(error)}`);
    }
    await Promise.all(this.dispatchers.map((d) => d.idle()));
  }

  private prefetch(): number {
    return this.options.prefetch ?? 20;
  }

  private broadcastQueueName(): string {
    const owner = this.options.queue ?? 'publisher';
    const instanceSuffix = randomUUID().slice(0, 8);
    return `${EXCHANGE.Broadcast}.${owner}.${hostname()}.${instanceSuffix}`;
  }
}

function isBrokerHeader(name: string): boolean {
  return (
    name === 'x-death' ||
    name === 'x-delivery-count' ||
    name.startsWith('x-first-death-') ||
    name.startsWith('x-last-death-')
  );
}

/** amqplib's errors for a call cut off by a closing channel or connection. */
function isCutOffByDisconnect(error: unknown): boolean {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  return (
    name === 'IllegalOperationError' ||
    message === 'Connection closed' ||
    (typeof message === 'string' && message.startsWith('Channel ended'))
  );
}
