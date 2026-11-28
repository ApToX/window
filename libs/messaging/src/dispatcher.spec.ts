import type { ConsumeMessage } from 'amqplib';
import {
  type BusLogger,
  type DeliveryChannel,
  Dispatcher,
  MAX_MESSAGE_BYTES,
  type MessageHandler,
  NonRetryableError,
  RETRY_COUNT_HEADER,
} from './dispatcher.js';
import { RETRY_DELAY_MS } from './topology.js';

const silent: BusLogger = { log: () => {}, warn: () => {}, error: () => {} };

function message(body: string, type = 'scan.received', retries?: number): ConsumeMessage {
  return {
    content: Buffer.from(body),
    fields: { routingKey: type },
    properties: {
      type,
      messageId: 'm-1',
      headers: retries === undefined ? {} : { [RETRY_COUNT_HEADER]: retries },
    },
  } as unknown as ConsumeMessage;
}

function setup(handler: MessageHandler, retry = vi.fn().mockResolvedValue(undefined)) {
  const channel = { ack: vi.fn(), nack: vi.fn(), retry } satisfies DeliveryChannel;
  const dispatcher = new Dispatcher(channel, new Map([['scan.received', handler]]), 3, silent);
  return { channel, dispatcher };
}

describe('Dispatcher', () => {
  it('acknowledges after the handler succeeds', async () => {
    const handler = vi.fn();
    const { channel, dispatcher } = setup(handler);
    const msg = message('{"scanId":"s-1"}');

    await expect(dispatcher.dispatch(msg)).resolves.toBe('acked');

    expect(handler).toHaveBeenCalledWith(
      { scanId: 's-1' },
      { routingKey: 'scan.received', messageId: 'm-1', attempt: 0 },
    );
    expect(channel.ack).toHaveBeenCalledWith(msg);
  });

  it('copies a failed message to the retry queue before acknowledging the original', async () => {
    const order: string[] = [];
    const retry = vi.fn(async () => void order.push('retry'));
    const { channel, dispatcher } = setup(() => Promise.reject(new Error('db down')), retry);
    channel.ack.mockImplementation(() => order.push('ack'));

    await expect(dispatcher.dispatch(message('{}', 'scan.received', 1))).resolves.toBe('retried');

    expect(retry).toHaveBeenCalledWith(expect.anything(), 2);
    expect(order).toEqual(['retry', 'ack']);
  });

  it('parks a message once its retries are used up', async () => {
    const { channel, dispatcher } = setup(() => Promise.reject(new Error('still down')));
    const msg = message('{}', 'scan.received', 3);

    await expect(dispatcher.dispatch(msg)).resolves.toBe('parked');

    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(channel.retry).not.toHaveBeenCalled();
  });

  it('parks a non-retryable failure straight away', async () => {
    const { channel, dispatcher } = setup(() => {
      throw new NonRetryableError('unknown endpoint');
    });

    await expect(dispatcher.dispatch(message('{}'))).resolves.toBe('parked');
    expect(channel.retry).not.toHaveBeenCalled();
  });

  it('keeps retrying a failure caused by a dependency being down, without using up attempts', async () => {
    const down = Object.assign(new Error('database is starting up'), { outage: true });
    const channel = { ack: vi.fn(), nack: vi.fn(), retry: vi.fn().mockResolvedValue(undefined) };
    const dispatcher = new Dispatcher(
      channel,
      new Map([['scan.received', () => Promise.reject(down)]]),
      3,
      silent,
      (error) => (error as { outage?: boolean }).outage === true,
    );
    // Well past the 3 allowed retries.
    const msg = message('{}', 'scan.received', 7);

    await expect(dispatcher.dispatch(msg)).resolves.toBe('retried');

    expect(channel.retry).toHaveBeenCalledWith(msg, 7);
    expect(channel.nack).not.toHaveBeenCalled();
  });

  describe('pause after a dependency outage', () => {
    const down = Object.assign(new Error('connection refused'), { outage: true });
    const isOutage = (error: unknown) => (error as { outage?: boolean }).outage === true;

    function pausing(handler: MessageHandler) {
      const channel = { ack: vi.fn(), nack: vi.fn(), retry: vi.fn().mockResolvedValue(undefined) };
      const dispatcher = new Dispatcher(
        channel,
        new Map([['scan.received', handler]]),
        3,
        silent,
        isOutage,
      );
      return { channel, dispatcher };
    }

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('holds the next deliveries for one retry delay, then runs them', async () => {
      const handler = vi.fn().mockRejectedValueOnce(down);
      const { channel, dispatcher } = pausing(handler);
      await expect(dispatcher.dispatch(message('{}'))).resolves.toBe('retried');

      const held = message('{}');
      const outcome = dispatcher.dispatch(held);
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(channel.ack).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await expect(outcome).resolves.toBe('acked');
      expect(handler).toHaveBeenCalledTimes(2);
      expect(channel.ack).toHaveBeenLastCalledWith(held);
    });

    it('does not pause after an ordinary failure', async () => {
      const handler = vi.fn().mockRejectedValueOnce(new Error('handler bug'));
      const { dispatcher } = pausing(handler);
      await expect(dispatcher.dispatch(message('{}'))).resolves.toBe('retried');

      await expect(dispatcher.dispatch(message('{}'))).resolves.toBe('acked');
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('pauses again when a held delivery fails with the outage, keeping its attempt count', async () => {
      const handler = vi.fn().mockRejectedValueOnce(down).mockRejectedValueOnce(down);
      const { channel, dispatcher } = pausing(handler);
      await dispatcher.dispatch(message('{}'));
      // Well past the 3 allowed retries, so a counted failure would park it.
      const held = message('{}', 'scan.received', 7);
      const heldOutcome = dispatcher.dispatch(held);

      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
      await expect(heldOutcome).resolves.toBe('retried');
      expect(channel.retry).toHaveBeenLastCalledWith(held, 7);

      const next = dispatcher.dispatch(message('{}'));
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
      expect(handler).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await expect(next).resolves.toBe('acked');
      expect(channel.nack).not.toHaveBeenCalled();
    });

    it('ends the pause as soon as a delivery already in flight succeeds', async () => {
      let finish!: () => void;
      const handler = vi
        .fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
        .mockRejectedValueOnce(down);
      const { channel, dispatcher } = pausing(handler);
      const inFlight = dispatcher.dispatch(message('{}'));
      await dispatcher.dispatch(message('{}'));
      const held = dispatcher.dispatch(message('{}'));
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).toHaveBeenCalledTimes(2);

      finish();

      await expect(inFlight).resolves.toBe('acked');
      await expect(held).resolves.toBe('acked');
      expect(handler).toHaveBeenCalledTimes(3);
      expect(channel.ack).toHaveBeenCalledTimes(3);
    });

    it('lets go of held deliveries unsettled when released, and stops pausing', async () => {
      const handler = vi.fn().mockRejectedValueOnce(down);
      const { channel, dispatcher } = pausing(handler);
      await dispatcher.dispatch(message('{}'));
      const held = dispatcher.dispatch(message('{}'));

      dispatcher.releaseHeld();

      await expect(held).resolves.toBe('released');
      await expect(dispatcher.idle()).resolves.toBeUndefined();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(channel.ack).toHaveBeenCalledTimes(1);
      expect(channel.nack).not.toHaveBeenCalled();
      expect(channel.retry).toHaveBeenCalledTimes(1);
      await expect(dispatcher.dispatch(message('{}'))).resolves.toBe('acked');
    });
  });

  it('parks a non-retryable failure thrown by another copy of the package', async () => {
    const fromOtherCopy = Object.assign(new Error('unknown endpoint'), {
      [Symbol.for('@window/messaging.NonRetryableError')]: true,
    });
    const { channel, dispatcher } = setup(() => Promise.reject(fromOtherCopy));

    await expect(dispatcher.dispatch(message('{}'))).resolves.toBe('parked');
    expect(channel.retry).not.toHaveBeenCalled();
    expect(new Error('db down')).not.toBeInstanceOf(NonRetryableError);
  });

  it('keeps the ordinary instanceof check for a subclass', () => {
    class UnknownEndpointError extends NonRetryableError {}

    expect(new UnknownEndpointError('x')).toBeInstanceOf(NonRetryableError);
    expect(new UnknownEndpointError('x')).toBeInstanceOf(UnknownEndpointError);
    expect(new NonRetryableError('x')).not.toBeInstanceOf(UnknownEndpointError);
  });

  it('parks a body that is not JSON and a type nobody handles', async () => {
    const { channel, dispatcher } = setup(vi.fn());

    await expect(dispatcher.dispatch(message('not json'))).resolves.toBe('parked');
    await expect(dispatcher.dispatch(message('{}', 'other.event'))).resolves.toBe('parked');
    expect(channel.nack).toHaveBeenCalledTimes(2);
  });

  it('requeues the original, after the retry delay, when the retry copy cannot be confirmed', async () => {
    vi.useFakeTimers();
    try {
      const retry = vi.fn().mockRejectedValue(new Error('broker gone'));
      const { channel, dispatcher } = setup(() => Promise.reject(new Error('db down')), retry);
      const msg = message('{}');

      const outcome = dispatcher.dispatch(msg);
      // An immediate requeue redelivers at once, a hot loop that uses up x-delivery-limit.
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
      expect(channel.nack).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      await expect(outcome).resolves.toBe('requeued');
      expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
      expect(channel.ack).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a retry header that is not a number as the first attempt', async () => {
    const { channel, dispatcher } = setup(() => Promise.reject(new Error('db down')));
    const msg = message('{}');
    msg.properties.headers = { [RETRY_COUNT_HEADER]: 'garbage' };

    await expect(dispatcher.dispatch(msg)).resolves.toBe('retried');
    expect(channel.retry).toHaveBeenCalledWith(msg, 1);
  });

  it('parks a body over the size cap without parsing it', async () => {
    const handler = vi.fn();
    const { channel, dispatcher } = setup(handler);
    const msg = message(JSON.stringify({ padding: 'a'.repeat(MAX_MESSAGE_BYTES) }));

    await expect(dispatcher.dispatch(msg)).resolves.toBe('parked');
    expect(handler).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
  });

  it('drops a failed broadcast, which has no parking queue', async () => {
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const channel = { ack: vi.fn(), nack: vi.fn(), retry: vi.fn() };
    const dispatcher = new Dispatcher(
      channel,
      new Map([['scan.received', () => Promise.reject(new Error('reload failed'))]]),
      0,
      logger,
      undefined,
      true,
    );
    const msg = message('{}');

    await expect(dispatcher.dispatch(msg)).resolves.toBe('dropped');
    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(channel.retry).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('Parking'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Dropping'));
  });

  it('retries as an ordinary failure when isDependencyOutage itself throws', async () => {
    const channel = { ack: vi.fn(), nack: vi.fn(), retry: vi.fn().mockResolvedValue(undefined) };
    const dispatcher = new Dispatcher(
      channel,
      new Map([['scan.received', () => Promise.reject(new Error('db down'))]]),
      3,
      silent,
      () => {
        throw new Error('bug in the classifier');
      },
    );
    const msg = message('{}');

    await expect(dispatcher.dispatch(msg)).resolves.toBe('retried');
    expect(channel.retry).toHaveBeenCalledWith(msg, 1);
  });

  it('still settles a delivery when the logger throws', async () => {
    const throwing: BusLogger = {
      log: () => {
        throw new Error('log sink down');
      },
      warn: () => {
        throw new Error('log sink down');
      },
      error: () => {
        throw new Error('log sink down');
      },
    };
    const channel = { ack: vi.fn(), nack: vi.fn(), retry: vi.fn().mockResolvedValue(undefined) };
    const dispatcher = new Dispatcher(
      channel,
      new Map([['scan.received', () => Promise.reject(new Error('db down'))]]),
      3,
      throwing,
    );
    const msg = message('{}');

    await expect(dispatcher.dispatch(msg)).resolves.toBe('retried');
    expect(channel.ack).toHaveBeenCalledTimes(1);
    expect(channel.nack).not.toHaveBeenCalled();
  });

  it('requeues a delivery when settling it fails', async () => {
    const { channel, dispatcher } = setup(vi.fn());
    channel.ack.mockImplementation(() => {
      throw new Error('Channel closed');
    });
    const msg = message('{}');

    await expect(dispatcher.dispatch(msg)).resolves.toBe('requeued');
    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
    // The handler succeeded: a failed ack must not spend an attempt or queue a retry copy.
    expect(channel.retry).not.toHaveBeenCalled();
  });

  it('requeues at once, not after the retry delay, when the ack after a retry copy fails', async () => {
    vi.useFakeTimers();
    try {
      const { channel, dispatcher } = setup(() => Promise.reject(new Error('db down')));
      channel.ack.mockImplementation(() => {
        throw new Error('Channel closed');
      });
      const msg = message('{}');

      const outcome = dispatcher.dispatch(msg);
      await vi.advanceTimersByTimeAsync(0);

      expect(channel.retry).toHaveBeenCalledTimes(1);
      expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
      await expect(outcome).resolves.toBe('requeued');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports when every delivery in flight has settled', async () => {
    let finish!: () => void;
    const { channel, dispatcher } = setup(() => new Promise<void>((resolve) => (finish = resolve)));
    void dispatcher.dispatch(message('{}'));
    let idle = false;
    const waiting = dispatcher.idle().then(() => (idle = true));

    await Promise.resolve();
    expect(idle).toBe(false);
    finish();
    await waiting;

    expect(channel.ack).toHaveBeenCalledTimes(1);
  });
});
