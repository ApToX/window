import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { EventMap, RoutingKey } from '@window/contracts';
import { MessageBus, type PublishOptions } from '@window/messaging';

/**
 * Publishes on behalf of an HTTP request. A request succeeds only once RabbitMQ confirmed the
 * message; otherwise the caller gets 503 and must retry, so a report is never silently dropped.
 */
@Injectable()
export class EventPublisher {
  private readonly logger = new Logger(EventPublisher.name);

  constructor(private readonly bus: MessageBus) {}

  async publish<K extends RoutingKey>(
    routingKey: K,
    payload: EventMap[K],
    options?: PublishOptions,
  ): Promise<void> {
    try {
      await this.bus.publish(routingKey, payload, options);
    } catch (error) {
      this.logger.error(`Could not publish ${routingKey}`, String(error));
      throw new ServiceUnavailableException('Message broker unavailable, retry later');
    }
  }
}
