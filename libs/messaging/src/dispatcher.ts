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
 * Twice the biggest valid event (api-gateway accepts 2 MB bodies), so only a broken or hostile
 * producer reaches it.
 */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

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

export type Outcome = 'acked' | 'retried' | 'parked' | 'requeued' | 'dropped' | 'released';

interface Pause {
  over: Promise<void>;
  end: () => void;
  timer: NodeJS.Timeout;
  /** Its deliveries are let go unsettled: their channel closed, so the broker requeues them. */
  released: boolean;
}

/**
 * Settles one delivery. The original is acknowledged only after the handler succeeded or a copy
 * is safely in the retry queue, so a crash at any point redelivers rather than loses it.
 */
export class Dispatcher {
  private readonly logger: BusLogger;
  private readonly inFlight = new Set<Promise<Outcome>>();
  private pause?: Pause;

  constructor(
    private readonly channel: DeliveryChannel,
    private readonly handlers: ReadonlyMap<string, MessageHandler>,
    private readonly maxRetries: number,
    logger: BusLogger,
    /** Failures that mean a dependency is down: retried without using up `maxRetries`. */
    private readonly isDependencyOutage: (error: unknown) => boolean = () => false,
    /** Broadcast queues have no parking queue, so rejecting a failure discards it. */
    private readonly dropFailures = false,
  ) {
    this.logger = neverThrowing(logger);
  }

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

  async idle(): Promise<void> {
    await Promise.all(this.inFlight);
  }

  /**
   * Ends a pause early without running the deliveries it holds. Call it when the channel that
   * delivered them closes (or is about to), since the broker then requeues them itself.
   */
  releaseHeld(): void {
    this.endPause(true);
  }

  private async settle(message: ConsumeMessage): Promise<Outcome> {
    const pause = this.pause;
    if (pause) {
      await pause.over;
      if (pause.released) {
        return 'released';
      }
    }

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
    // A success proves the dependency is back: one sporadic outage error must not stall the queue.
    this.endPause(false);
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
    if (isOutage) {
      this.pauseDeliveries();
    }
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
      // Requeued at once, the original would be redelivered at once: a hot loop that uses up
      // x-delivery-limit.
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

  /**
   * Holds the deliveries that arrive next, unacknowledged, for one retry delay. Prefetch caps how
   * many the broker hands over meanwhile, so an outage costs a few messages per delay instead of
   * cycling the whole backlog through the retry queue. The held ones then run together; any outage
   * failure among them starts the next pause, and any success ends a pause at once.
   */
  private pauseDeliveries(): void {
    if (this.pause) {
      return;
    }
    let end!: () => void;
    const over = new Promise<void>((resolve) => (end = resolve));
    const pause: Pause = {
      over,
      end,
      released: false,
      timer: setTimeout(() => {
        if (this.pause === pause) {
          this.pause = undefined;
        }
        end();
      }, RETRY_DELAY_MS),
    };
    // A pause must not keep a closing process alive.
    pause.timer.unref();
    this.pause = pause;
  }

  private endPause(released: boolean): void {
    const pause = this.pause;
    if (!pause) {
      return;
    }
    this.pause = undefined;
    pause.released = released;
    clearTimeout(pause.timer);
    pause.end();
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

/** Logging must never stop a delivery from being settled. */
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
