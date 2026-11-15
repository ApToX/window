import type { ConsumeMessage } from 'amqplib';
import {
  type BusLogger,
  type DeliveryChannel,
  Dispatcher,
  type MessageHandler,
  NonRetryableError,
  RETRY_COUNT_HEADER,
} from './dispatcher.js';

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
    const down = Object.assign(new Error('database is starting up'), { transient: true });
    const channel = { ack: vi.fn(), nack: vi.fn(), retry: vi.fn().mockResolvedValue(undefined) };
    const dispatcher = new Dispatcher(
      channel,
      new Map([['scan.received', () => Promise.reject(down)]]),
      3,
      silent,
      (error) => (error as { transient?: boolean }).transient === true,
    );
    // Well past the 3 allowed retries.
    const msg = message('{}', 'scan.received', 7);

    await expect(dispatcher.dispatch(msg)).resolves.toBe('retried');

    expect(channel.retry).toHaveBeenCalledWith(msg, 7);
    expect(channel.nack).not.toHaveBeenCalled();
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

  it('requeues the original when the retry copy cannot be confirmed', async () => {
    const retry = vi.fn().mockRejectedValue(new Error('broker gone'));
    const { channel, dispatcher } = setup(() => Promise.reject(new Error('db down')), retry);
    const msg = message('{}');

    await expect(dispatcher.dispatch(msg)).resolves.toBe('requeued');

    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
    expect(channel.ack).not.toHaveBeenCalled();
  });
});
