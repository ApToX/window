import type { ConsumeMessage } from 'amqplib';
import { RETRY_DELAY_MS } from './topology.js';

const NON_RETRYABLE = Symbol.for('@window/messaging.NonRetryableError');

/** Thrown by a handler when retrying cannot help; the message is parked straight away. */
export class NonRetryableError extends Error {
  override readonly name = 'NonRetryableError';
  readonly [NON_RETRYABLE] = true;

  /**
   * Checks a global brand instead of the prototype: when two copies of this package are loaded, a
   * plain `instanceof` misses errors from the other copy and the message is retried 10 times.
   * A subclass keeps the ordinary prototype check, so it does not match every NonRetryableError.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (this !== NonRetryableError) {
      return Function.prototype[Symbol.hasInstance].call(this, value);
    }
    return typeof value === 'object' && value !== null && NON_RETRYABLE in value;
  }
}

/** Header counting how many times a message went through the retry queue. */
export const RETRY_COUNT_HEADER = 'x-window-retry-count';

/**
 * Largest body parsed; a bigger one is parked unread. RabbitMQ 4's default `max_message_size`, so
 * the cap parks nothing the broker accepts with its defaults: `connections.present` has no entry
 * limit and passes 4 MiB at about 38,000 connections on one tcp-commander.
 */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export interface MessageMeta {
  routingKey: string;
  messageId?: string;
  /**
   * 0 on the first delivery, then 1, 2, … after each counted retry. A retry because a dependency
   * was down (`isDependencyOutage`) keeps the count, so the same attempt can be delivered many times.
   */
  attempt: number;
}

export type MessageHandler<T = unknown> = (payload: T, meta: MessageMeta) => Promise<void> | void;

export interface BusLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string, trace?: string): void;
}

/** The channel operations a delivery can end in. */
export interface DeliveryChannel {
  ack(message: ConsumeMessage): void;
  nack(message: ConsumeMessage, allUpTo?: boolean, requeue?: boolean): void;
  /** Copies the message to the retry queue; resolves once the broker confirms the copy. */
  retry(message: ConsumeMessage, attempt: number): Promise<void>;
}

/** `dropped`: a broadcast that failed; its queue has no parking queue, so rejecting discards it. */
export type Outcome = 'acked' | 'retried' | 'parked' | 'requeued' | 'dropped';

/**
 * Settles one delivery. The original is acknowledged only after the handler succeeded or a copy
 * is safely in the retry queue, so a crash at any point redelivers rather than loses it.
 */
export class Dispatcher {
  private readonly logger: BusLogger;
  private readonly inFlight = new Set<Promise<Outcome>>();

  constructor(
    private readonly channel: DeliveryChannel,
    private readonly handlers: ReadonlyMap<string, MessageHandler>,
    private readonly maxRetries: number,
    logger: BusLogger,
    /** Failures that mean a dependency is down: retried without using up `maxRetries`. */
    private readonly isDependencyOutage: (error: unknown) => boolean = () => false,
    /** For broadcast queues, which have no parking queue: a failure is dropped, not parked. */
    private readonly dropFailures = false,
  ) {
    this.logger = neverThrowing(logger);
  }

  /** Settles the delivery. Never rejects: an unexpected failure requeues the message. */
  dispatch(message: ConsumeMessage): Promise<Outcome> {
    const outcome = this.settle(message).catch((error: unknown) => {
      this.logger.error(`Could not settle ${labelOf(message)}; requeueing it`, String(error));
      try {
        this.channel.nack(message, false, true);
      } catch {
        // The channel is gone, so the broker requeues the message itself.
      }
      return 'requeued' as const;
    });
    this.inFlight.add(outcome);
    void outcome.then(() => this.inFlight.delete(outcome));
    return outcome;
  }

  /** Resolves once every delivery dispatched so far has settled; for a graceful shutdown. */
  async idle(): Promise<void> {
    await Promise.all(this.inFlight);
  }

  private async settle(message: ConsumeMessage): Promise<Outcome> {
    const routingKey = String(message.properties.type ?? message.fields.routingKey);
    const retries = Number(message.properties.headers?.[RETRY_COUNT_HEADER] ?? 0);
    // A header that is not a number would make every comparison false and never park.
    const attempt = Number.isFinite(retries) ? retries : 0;
    const label = labelOf(message);

    const handler = this.handlers.get(routingKey);
    if (!handler) {
      return this.park(message, `${label}: no handler registered`);
    }

    if (message.content.length > MAX_MESSAGE_BYTES) {
      return this.park(message, `${label}: body over ${MAX_MESSAGE_BYTES} bytes`);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(message.content.toString('utf8'));
    } catch {
      return this.park(message, `${label}: body is not valid JSON`);
    }

    try {
      await handler(payload, { routingKey, messageId: message.properties.messageId, attempt });
    } catch (error) {
      return this.settleFailedDelivery(message, label, attempt, error);
    }
    // Outside the try: a failed ack is not a failed handler (dispatch requeues it).
    this.channel.ack(message);
    return 'acked';
  }

  /** Parks, retries, or (when even the retry cannot be scheduled) requeues a failed delivery. */
  private async settleFailedDelivery(
    message: ConsumeMessage,
    label: string,
    attempt: number,
    error: unknown,
  ): Promise<Outcome> {
    const reason = errorMessageOf(error);

    if (error instanceof NonRetryableError) {
      return this.park(message, `${label}: ${reason}`);
    }

    // The message is fine and the dependency will return: parking it would drop accepted work
    // after any outage longer than the retry budget. So an outage neither parks nor counts.
    const isOutage = this.isOutage(error);
    if (!isOutage && attempt >= this.maxRetries) {
      return this.park(message, `${label}: gave up after ${attempt} retries: ${reason}`);
    }

    let nextAttempt = attempt + 1;
    if (isOutage) {
      nextAttempt = attempt;
    }

    try {
      await this.channel.retry(message, nextAttempt);
    } catch (retryError) {
      // The broker refused or did not confirm the copy; leave the original where it is. Requeued at
      // once it would be redelivered at once, a hot loop that uses up x-delivery-limit.
      this.logger.error(`${label}: could not schedule a retry`, String(retryError));
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      this.channel.nack(message, false, true);
      return 'requeued';
    }
    this.channel.ack(message);

    if (isOutage) {
      this.logger.warn(
        `${label}: dependency unavailable, retrying without counting an attempt: ${reason}`,
      );
    } else {
      this.logger.warn(`${label}: attempt ${attempt + 1} failed, retrying: ${reason}`);
    }
    return 'retried';
  }

  /** A throwing classifier must not leave the message unsettled: its error counts as ordinary. */
  private isOutage(error: unknown): boolean {
    try {
      return this.isDependencyOutage(error);
    } catch (classifierError) {
      this.logger.error('isDependencyOutage threw', String(classifierError));
      return false;
    }
  }

  /** Rejecting without requeue dead-letters the message into the service's parking queue. */
  private park(message: ConsumeMessage, reason: string): Outcome {
    this.channel.nack(message, false, false);
    if (this.dropFailures) {
      this.logger.warn(`Dropping broadcast: ${reason}`);
      return 'dropped';
    }
    this.logger.error(`Parking message: ${reason}`);
    return 'parked';
  }
}

function labelOf(message: ConsumeMessage): string {
  const routingKey = String(message.properties.type ?? message.fields.routingKey);
  return `${routingKey} ${message.properties.messageId ?? ''}`.trim();
}

/** A logger that cannot throw, so logging never stops a delivery from being settled. */
function neverThrowing(logger: BusLogger): BusLogger {
  const guard =
    (write: (message: string, trace?: string) => void) => (message: string, trace?: string) => {
      try {
        if (trace === undefined) {
          write.call(logger, message);
        } else {
          write.call(logger, message, trace);
        }
      } catch {
        // Nothing left to report it to.
      }
    };
  return { log: guard(logger.log), warn: guard(logger.warn), error: guard(logger.error) };
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
