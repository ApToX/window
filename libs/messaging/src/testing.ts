import type { EventMap, Queue, RoutingKey } from '@window/contracts';
import type { MessageHandler } from './dispatcher.js';
import {
  assertBroadcast,
  assertSubscribed,
  type MessageBus,
  type PublishOptions,
  validated,
} from './message-bus.js';

export interface PublishedMessage {
  routingKey: RoutingKey;
  payload: unknown;
  options?: PublishOptions;
}

/**
 * In-memory stand-in for `MessageBus` in tests. Registering a handler applies the same rules
 * (the queue must be subscribed in `SUBSCRIPTIONS`) and delivering applies the same payload
 * validation, so a missing binding or an invalid fixture fails the test instead of the deploy.
 * `publish` records the message; `vi.spyOn(bus, 'publish')` makes it fail or wait.
 */
export class FakeMessageBus {
  readonly published: PublishedMessage[] = [];
  private readonly handlers = new Map<string, MessageHandler>();
  private readonly broadcastHandlers = new Map<string, MessageHandler>();

  /** `queue`: the work queue of the service under test; omit for a publish-only service. */
  constructor(private readonly queue?: Queue) {}

  on<K extends RoutingKey>(routingKey: K, handler: MessageHandler<EventMap[K]>): void {
    assertSubscribed(this.queue, routingKey);
    this.handlers.set(routingKey, validated(routingKey, handler));
  }

  onBroadcast<K extends RoutingKey>(routingKey: K, handler: MessageHandler<EventMap[K]>): void {
    assertBroadcast(routingKey);
    this.broadcastHandlers.set(routingKey, validated(routingKey, handler));
  }

  async publish<K extends RoutingKey>(
    routingKey: K,
    payload: EventMap[K],
    options?: PublishOptions,
  ): Promise<void> {
    this.published.push({ routingKey, payload, options });
  }

  /** Runs the handler registered for the key, as the bus does for one delivery. */
  async deliver<K extends RoutingKey>(
    routingKey: K,
    payload: EventMap[K],
    attempt = 0,
  ): Promise<void> {
    const handler = this.handlers.get(routingKey) ?? this.broadcastHandlers.get(routingKey);
    if (!handler) {
      throw new Error(`No handler registered for ${routingKey}`);
    }
    await handler(payload, { routingKey, attempt });
  }

  /** The payloads published under one routing key, in order. */
  payloads<K extends RoutingKey>(routingKey: K): EventMap[K][] {
    return this.published
      .filter((message) => message.routingKey === routingKey)
      .map((message) => message.payload as EventMap[K]);
  }

  /** This fake typed as the real bus, for constructors that take a `MessageBus`. */
  asBus(): MessageBus {
    return this as unknown as MessageBus;
  }
}
