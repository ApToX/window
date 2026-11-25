/**
 * Rules for registering a handler, shared by `MessageBus` and `FakeMessageBus` so the fake cannot
 * drift from the real bus. Internal: not exported from the package entry point.
 */
import {
  BROADCAST_KEYS,
  EVENT_SCHEMAS,
  type EventMap,
  issueMessages,
  type Queue,
  type RoutingKey,
  SUBSCRIPTIONS,
} from '@window/contracts';
import { type MessageHandler, NonRetryableError } from './dispatcher.js';

/** Throws unless `SUBSCRIPTIONS` binds the queue to the routing key. */
export function assertSubscribed(queue: Queue | undefined, routingKey: RoutingKey): void {
  if (!queue || !SUBSCRIPTIONS[queue].includes(routingKey)) {
    throw new Error(`${queue ?? 'This service'} is not subscribed to ${routingKey}`);
  }
}

/** Throws unless the routing key goes to the broadcast exchange. */
export function assertBroadcast(routingKey: RoutingKey): void {
  if (!BROADCAST_KEYS.includes(routingKey)) {
    throw new Error(`${routingKey} is not a broadcast routing key`);
  }
}

/**
 * Throws unless the payload matches its routing key's schema; for publishing. A
 * `NonRetryableError`: the bug is in the producer, so a handler parks at once and a caller can tell
 * it from a broker outage.
 */
export function assertValidPayload(routingKey: RoutingKey, payload: unknown): void {
  const result = EVENT_SCHEMAS[routingKey].safeParse(payload);
  if (!result.success) {
    const problems = issueMessages(result.error).join('; ');
    throw new NonRetryableError(`Published an invalid ${routingKey} payload: ${problems}`);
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
      const problems = issueMessages(result.error).join('; ');
      throw new NonRetryableError(`invalid ${routingKey} payload: ${problems}`);
    }
    // EVENT_SCHEMAS[K] is checked against EventMap[K]; TypeScript cannot correlate the generic.
    return handler(result.data as EventMap[K], meta);
  };
}
