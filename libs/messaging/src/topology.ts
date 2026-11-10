import type { ConfirmChannel } from 'amqplib';
import { EXCHANGE, QUEUE, type Queue } from '@window/contracts';

/**
 * How long a failed message waits before it is redelivered.
 * Part of the queue declaration, so every service must agree on it.
 */
export const RETRY_DELAY_MS = 5_000;

/** Redeliveries (crashes, requeues) after which RabbitMQ itself parks a message. */
const DELIVERY_LIMIT = 50;

export const retryQueue = (queue: Queue): string => `${queue}.retry`;
export const parkingQueue = (queue: Queue): string => `${queue}.parking`;
export const UNROUTABLE_QUEUE = EXCHANGE.Unroutable;

/**
 * Dead-lettering is at-least-once, so a message moved between queues survives a broker crash.
 * RabbitMQ requires `reject-publish` overflow for that strategy.
 */
const SAFE_DEAD_LETTERING = {
  'x-dead-letter-strategy': 'at-least-once',
  'x-overflow': 'reject-publish',
};

/**
 * Declares every exchange and queue of the system, idempotently.
 *
 * All services run this, not only consumers, so a publisher that starts first never sends into a
 * topic with nothing bound to it.
 *
 * Per work queue `Q` (quorum, replicated when clustered):
 * - `Q`         bound to its routing keys; rejected or over-delivered messages dead-letter to `Q.parking`.
 * - `Q.retry`   no consumer; messages wait `RETRY_DELAY_MS`, then dead-letter back to `Q`.
 * - `Q.parking` no consumer; poison messages wait here for an operator.
 */
export async function declareTopology(
  channel: ConfirmChannel,
  subscriptions: Record<Queue, readonly string[]>,
): Promise<void> {
  await channel.assertExchange(EXCHANGE.Unroutable, 'fanout', { durable: true });
  await channel.assertQueue(UNROUTABLE_QUEUE, {
    durable: true,
    arguments: { 'x-queue-type': 'quorum' },
  });
  await channel.bindQueue(UNROUTABLE_QUEUE, EXCHANGE.Unroutable, '');

  await channel.assertExchange(EXCHANGE.Events, 'topic', {
    durable: true,
    alternateExchange: EXCHANGE.Unroutable,
  });
  await channel.assertExchange(EXCHANGE.Broadcast, 'topic', { durable: true });

  for (const queue of Object.values(QUEUE)) {
    await channel.assertQueue(parkingQueue(queue), {
      durable: true,
      arguments: { 'x-queue-type': 'quorum' },
    });
    await channel.assertQueue(retryQueue(queue), {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-message-ttl': RETRY_DELAY_MS,
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': queue,
        ...SAFE_DEAD_LETTERING,
      },
    });
    await channel.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-delivery-limit': DELIVERY_LIMIT,
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': parkingQueue(queue),
        ...SAFE_DEAD_LETTERING,
      },
    });

    for (const routingKey of subscriptions[queue]) {
      await channel.bindQueue(queue, EXCHANGE.Events, routingKey);
    }
  }
}
