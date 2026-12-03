import { EventEmitter } from 'node:events';
import type { ConsumeMessage } from 'amqplib';
import { QUEUE, ROUTING_KEY, type ScanAnalyzedEvent } from '@window/contracts';
import { NonRetryableError, type BusLogger } from './dispatcher.js';
import { MessageBus } from './message-bus.js';

class FakeChannel extends EventEmitter {
  private closing = false;
  assertExchange = vi.fn(async () => {});
  assertQueue = vi.fn(async () => {});
  bindQueue = vi.fn(async () => {});
  ack = vi.fn<(message: ConsumeMessage) => void>(() => this.assertOpen());
  nack = vi.fn<(message: ConsumeMessage, allUpTo?: boolean, requeue?: boolean) => void>(() =>
    this.assertOpen(),
  );

  /** Like amqplib: sends throw once a close starts; 'close' fires only when the broker confirms. */
  close(): void {
    this.closing = true;
  }

  private assertOpen(): void {
    if (this.closing) {
      throw new Error('Channel closing');
    }
  }
}

/** Mimics amqp-connection-manager 5's ChannelWrapper: ack/nack go to whichever channel is current. */
class FakeChannelWrapper extends EventEmitter {
  current?: FakeChannel;
  private readonly setups: ((channel: FakeChannel) => unknown)[] = [];
  private readonly consumers: ((message: ConsumeMessage) => void)[] = [];

  constructor(setup?: (channel: FakeChannel) => unknown) {
    super();
    if (setup) {
      this.setups.push(setup);
    }
  }

  sendToQueue = vi.fn(async () => {});
  cancelAll = vi.fn(async () => {});

  async waitForConnect(): Promise<void> {
    if (!this.current) {
      await this.open();
    }
  }
  async close(): Promise<void> {
    this.current?.close();
    this.current = undefined;
  }
  async addSetup(setup: (channel: FakeChannel) => unknown): Promise<void> {
    this.setups.push(setup);
    if (this.current) {
      await setup(this.current);
    }
  }
  async consume(_queue: string, onMessage: (message: ConsumeMessage) => void): Promise<void> {
    this.consumers.push(onMessage);
  }
  ack(message: ConsumeMessage): void {
    this.current?.ack(message);
  }
  nack(message: ConsumeMessage, allUpTo?: boolean, requeue?: boolean): void {
    this.current?.nack(message, allUpTo, requeue);
  }

  /** A (re)connect: a new channel, with every setup run on it before consumers resume. */
  async open(): Promise<FakeChannel> {
    const channel = new FakeChannel();
    this.current = channel;
    channel.on('close', () => {
      if (this.current === channel) {
        this.current = undefined;
      }
    });
    for (const setup of this.setups) {
      await setup(channel);
    }
    this.emit('connect');
    return channel;
  }

  deliver(message: ConsumeMessage): void {
    for (const onMessage of this.consumers) {
      onMessage(message);
    }
  }
}

const wrappers: FakeChannelWrapper[] = [];
vi.mock('amqp-connection-manager', () => ({
  default: {
    connect: () => ({
      on: () => {},
      isConnected: () => true,
      close: async () => {
        await Promise.all(wrappers.map((wrapper) => wrapper.close()));
      },
      createChannel: (options: { setup?: (channel: FakeChannel) => unknown }) => {
        const wrapper = new FakeChannelWrapper(options.setup);
        wrappers.push(wrapper);
        return wrapper;
      },
    }),
  },
}));

const silent: BusLogger = { log: () => {}, warn: () => {}, error: () => {} };
const event: ScanAnalyzedEvent = {
  scanId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f',
  endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
  maliciousHashes: [],
};
const message = {
  content: Buffer.from(JSON.stringify(event)),
  fields: { routingKey: ROUTING_KEY.ScanAnalyzed, deliveryTag: 1 },
  properties: { type: ROUTING_KEY.ScanAnalyzed, headers: {} },
} as unknown as ConsumeMessage;

async function startConsumer(handler: () => Promise<void>, logger: BusLogger = silent) {
  wrappers.length = 0;
  const bus = new MessageBus({ url: 'amqp://test', queue: QUEUE.StateManager, logger });
  bus.on(ROUTING_KEY.ScanAnalyzed, handler);
  await bus.start();
  const publisher = wrappers[0]!;
  const consumer = wrappers[1]!;
  const firstChannel = consumer.current!;
  return { bus, publisher, consumer, firstChannel };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('MessageBus consumer channel', () => {
  it('acks on the channel that delivered the message', async () => {
    const { consumer, firstChannel } = await startConsumer(async () => {});

    consumer.deliver(message);
    await flush();

    expect(firstChannel.ack).toHaveBeenCalledWith(message);
  });

  it('does not settle a message on the channel that replaced the one that delivered it', async () => {
    let finishHandler!: () => void;
    const { consumer, firstChannel } = await startConsumer(
      () => new Promise<void>((resolve) => (finishHandler = resolve)),
    );

    consumer.deliver(message);
    await flush();
    // Reconnect while the handler runs: the broker requeued the delivery, tags restart at 1.
    firstChannel.emit('close');
    const secondChannel = await consumer.open();
    finishHandler();
    await flush();

    expect(secondChannel.ack).not.toHaveBeenCalled();
    expect(secondChannel.nack).not.toHaveBeenCalled();
    expect(firstChannel.ack).not.toHaveBeenCalled();
  });

  it('nacks a parked message on the channel that delivered it', async () => {
    const { consumer, firstChannel } = await startConsumer(async () => {
      throw new NonRetryableError('unusable');
    });

    consumer.deliver(message);
    await flush();

    expect(firstChannel.nack).toHaveBeenCalledWith(message, false, false);
  });

  it('does not nack a parked message on the channel that replaced the one that delivered it', async () => {
    let failHandler!: (error: Error) => void;
    const { consumer, firstChannel } = await startConsumer(
      () => new Promise<void>((_resolve, reject) => (failHandler = reject)),
    );

    consumer.deliver(message);
    await flush();
    firstChannel.emit('close');
    const secondChannel = await consumer.open();
    failHandler(new NonRetryableError('unusable'));
    await flush();

    expect(secondChannel.nack).not.toHaveBeenCalled();
    expect(firstChannel.nack).not.toHaveBeenCalled();
  });

  it('warns when it leaves a message unsettled because its channel closed', async () => {
    let finishHandler!: () => void;
    const warn = vi.fn<(message: string) => void>();
    const { consumer, firstChannel } = await startConsumer(
      () => new Promise<void>((resolve) => (finishHandler = resolve)),
      { ...silent, warn },
    );

    consumer.deliver(message);
    await flush();
    firstChannel.emit('close');
    finishHandler();
    await flush();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('its channel closed'));
  });

  it('is not ready while the consumer channel is closed, and ready again once reopened', async () => {
    const { bus, consumer, firstChannel } = await startConsumer(async () => {});
    expect(bus.isConnected()).toBe(true);

    // A channel-level error closes only the channel; the library reopens it only on reconnect.
    firstChannel.emit('close');
    expect(bus.isConnected()).toBe(false);

    await consumer.open();
    expect(bus.isConnected()).toBe(true);
  });

  it('does not settle or retry a message whose handler finishes after the shutdown drain', async () => {
    let finishHandler!: () => void;
    const { bus, publisher, consumer, firstChannel } = await startConsumer(
      () => new Promise<void>((resolve) => (finishHandler = resolve)),
    );

    consumer.deliver(message);
    await flush();
    vi.useFakeTimers();
    try {
      const closing = bus.close();
      await vi.advanceTimersByTimeAsync(5_000);
      await closing;
      finishHandler();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }

    expect(firstChannel.ack).not.toHaveBeenCalled();
    expect(firstChannel.nack).not.toHaveBeenCalled();
    expect(publisher.sendToQueue).not.toHaveBeenCalled();
  });

  it('is ready without a consumer channel when the bus only publishes', async () => {
    wrappers.length = 0;
    const bus = new MessageBus({ url: 'amqp://test', logger: silent });
    await bus.start();

    expect(bus.isConnected()).toBe(true);
  });
});
