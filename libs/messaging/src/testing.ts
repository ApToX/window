import {
  EVENT_SCHEMAS,
  type EventMap,
  issueMessages,
  type Queue,
  type RoutingKey,
} from '@window/contracts';
import type { MessageHandler } from './dispatcher.js';
import type { MessageBus, PublishOptions } from './message-bus.js';
import { assertBroadcast, assertSubscribed, validated } from './registration.js';

export interface PublishedMessage {
  routingKey: RoutingKey;
  payload: unknown;
  options?: PublishOptions;
}

/** The part of `MessageBus` that consumers and producers use. */
type BusSurface = Pick<MessageBus, 'on' | 'onBroadcast' | 'publish'>;

/**
 * In-memory stand-in for `MessageBus` in tests. Registering a handler applies the same rules
 * (the queue must be subscribed in `SUBSCRIPTIONS`) and delivering applies the same payload
 * validation, so a missing binding or an invalid fixture fails the test before it can reach a deploy.
 * `publish` records the message; `vi.spyOn(bus, 'publish')` makes it fail or wait.
 */
export class FakeMessageBus implements BusSurface {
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

  /**
   * Records the message. Stricter than the real bus: an invalid payload throws, because its
   * consumer would park it.
   */
  async publish<K extends RoutingKey>(
    routingKey: K,
    payload: EventMap[K],
    options?: PublishOptions,
  ): Promise<void> {
    const result = EVENT_SCHEMAS[routingKey].safeParse(payload);
    if (!result.success) {
      const problems = issueMessages(result.error).join('; ');
      throw new Error(`Published an invalid ${routingKey} payload: ${problems}`);
    }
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
    const payloads: EventMap[K][] = [];
    for (const message of this.published) {
      if (message.routingKey === routingKey) {
        // `publish` stored each payload under its own key, typed EventMap[K] there.
        payloads.push(message.payload as EventMap[K]);
      }
    }
    return payloads;
  }

  /**
   * This fake typed as the real bus, for constructors that take a `MessageBus` (the Nest
   * injection token). Only `BusSurface` is implemented, which `implements` keeps in sync.
   */
  asBus(): MessageBus {
    return this as BusSurface as MessageBus;
  }
}
