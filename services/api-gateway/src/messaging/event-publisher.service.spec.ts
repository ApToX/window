import { ServiceUnavailableException } from '@nestjs/common';
import { ROUTING_KEY } from '@window/contracts';
import type { MessageBus } from '@window/messaging';
import { EventPublisher } from './event-publisher.service.js';

describe('EventPublisher', () => {
  const event = { changedAt: '2026-11-02T10:00:00Z' };

  it('resolves once the broker confirmed the message', async () => {
    const publish = vi.fn().mockResolvedValue(undefined);

    await new EventPublisher({ publish } as unknown as MessageBus).publish(
      ROUTING_KEY.HashesUpdated,
      event,
    );

    expect(publish).toHaveBeenCalledWith(ROUTING_KEY.HashesUpdated, event, undefined);
  });

  it('turns an unconfirmed publish into 503, so the caller retries', async () => {
    const publish = vi.fn().mockRejectedValue(new Error('publish timeout'));
    const publisher = new EventPublisher({ publish } as unknown as MessageBus);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(publisher.publish(ROUTING_KEY.HashesUpdated, event)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
