import { EventEmitter } from 'node:events';
import type { ConsumeMessage } from 'amqplib';
import { EVENT_SCHEMAS, QUEUE, ROUTING_KEY, type ScanAnalyzedEvent } from '@window/contracts';
import { type BusLogger, NonRetryableError, RETRY_COUNT_HEADER } from './dispatcher.js';
import { MessageBus } from './message-bus.js';

class FakeChannel extends EventEmitter {
  assertExchange = vi.fn(async () => {});
  assertQueue = vi.fn(async () => {});
  bindQueue = vi.fn(async () => {});
  ack = vi.fn();
  nack = vi.fn();
}

class FakeWrapper extends EventEmitter {
  channel?: FakeChannel;
  readonly setups: ((channel: FakeChannel) => unknown)[] = [];
  readonly consumers: ((message: ConsumeMessage) => void)[] = [];
  setupError?: Error;
  publish = vi.fn(async () => {});
  sendToQueue = vi.fn(async () => {});
  cancelAll = vi.fn(async () => {});
  close = vi.fn(async () => {
    this.channel?.emit('close');
  });

  constructor(setup?: (channel: FakeChannel) => unknown) {
    super();
    if (setup) {
      this.setups.push(setup);
    }
  }

  async addSetup(setup: (channel: FakeChannel) => unknown): Promise<void> {
    this.setups.push(setup);
    if (this.channel) {
      await setup(this.channel);
    }
  }

  async consume(_queue: string, onMessage: (message: ConsumeMessage) => void): Promise<void> {
    this.consumers.push(onMessage);
  }

  /**
   * Like the library, a failed setup emits 'error' and then 'connect' anyway, unless the error
   * closed the channel (a broker reply code, or the connection dropping).
   */
  async waitForConnect(): Promise<void> {
    if (this.channel) {
      return;
    }
    const channel = new FakeChannel();
    this.channel = channel;
    for (const setup of this.setups) {
      await setup(channel);
    }
    if (this.setupError) {
      this.emit('error', this.setupError, { name: 'test' });
      const closesChannel =
        'code' in this.setupError || this.setupError.message.startsWith('Channel ended');
      if (closesChannel) {
        return new Promise(() => {}); // no 'connect' until the next reconnect
      }
    }
    this.emit('connect');
  }

  deliver(message: ConsumeMessage): void {
    for (const onMessage of this.consumers) {
      onMessage(message);
    }
  }
}

let wrappers: FakeWrapper[] = [];
let setupError: Error | undefined;
const connection = {
  on: vi.fn(),
  isConnected: vi.fn(() => true),
  close: vi.fn(async () => {}),
};
vi.mock('amqp-connection-manager', () => ({
  default: {
    connect: () => ({
      ...connection,
      createChannel: (options: { setup?: (channel: FakeChannel) => unknown }) => {
        const wrapper = new FakeWrapper(options.setup);
        wrapper.setupError = setupError;
        wrappers.push(wrapper);
        return wrapper;
      },
    }),
  },
}));

const silent: BusLogger = { log: () => {}, warn: () => {}, error: () => {} };
const analyzed: ScanAnalyzedEvent = {
  scanId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f',
  endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
  maliciousHashes: [],
};

function delivery(properties: Record<string, unknown> = {}): ConsumeMessage {
  return {
    content: Buffer.from(JSON.stringify(analyzed)),
    fields: { routingKey: ROUTING_KEY.ScanAnalyzed, deliveryTag: 1 },
    properties: { type: ROUTING_KEY.ScanAnalyzed, messageId: 'm-1', headers: {}, ...properties },
  } as unknown as ConsumeMessage;
}

async function startConsumer(handler: () => Promise<void> | void = () => {}) {
  const bus = new MessageBus({ url: 'amqp://test', queue: QUEUE.StateManager, logger: silent });
  bus.on(ROUTING_KEY.ScanAnalyzed, handler);
  await bus.start();
  const [publisher, consumer] = wrappers as [FakeWrapper, FakeWrapper];
  return { bus, publisher, consumer };
}

beforeEach(() => {
  wrappers = [];
  setupError = undefined;
  vi.clearAllMocks();
  connection.isConnected.mockReturnValue(true);
});

describe('MessageBus retry copy', () => {
  it('routes by the routing key when the message has no type, without broker x- headers', async () => {
    const { consumer, publisher } = await startConsumer(() => {
      throw new Error('db down');
    });

    consumer.deliver(
      delivery({
        type: undefined,
        headers: {
          'x-death': [{ count: 1 }],
          'x-delivery-count': 3,
          'x-first-death-queue': 'q',
          'x-window-trace': 'w-1',
          traceparent: 't-1',
        },
      }),
    );

    await vi.waitFor(() => expect(publisher.sendToQueue).toHaveBeenCalled());
    expect(publisher.sendToQueue).toHaveBeenCalledWith(
      `${QUEUE.StateManager}.retry`,
      expect.any(Buffer),
      expect.objectContaining({
        type: ROUTING_KEY.ScanAnalyzed,
        headers: { 'x-window-trace': 'w-1', traceparent: 't-1', [RETRY_COUNT_HEADER]: 1 },
      }),
    );
  });
});

describe('MessageBus outage pause', () => {
  const down = Object.assign(new Error('connection refused'), { outage: true });

  async function startPaused() {
    const handler = vi.fn().mockRejectedValueOnce(down);
    const bus = new MessageBus({
      url: 'amqp://test',
      queue: QUEUE.StateManager,
      isDependencyOutage: (error) => error === down,
      logger: silent,
    });
    bus.on(ROUTING_KEY.ScanAnalyzed, handler);
    await bus.start();
    const [publisher, consumer] = wrappers as [FakeWrapper, FakeWrapper];
    consumer.deliver(delivery());
    await vi.waitFor(() => expect(consumer.channel!.ack).toHaveBeenCalledTimes(1));
    expect(publisher.sendToQueue).toHaveBeenCalledTimes(1);
    // Held by the pause the first failure started.
    consumer.deliver(delivery({ messageId: 'm-2' }));
    return { bus, consumer, handler };
  }

  it('closes without waiting out the pause or running the held delivery', async () => {
    const { bus, consumer, handler } = await startPaused();
    const started = Date.now();

    await bus.close();

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(consumer.channel!.ack).toHaveBeenCalledTimes(1);
    expect(consumer.channel!.nack).not.toHaveBeenCalled();
  });

  it('lets go of the held delivery when its channel closes, and consumes at once after a reconnect', async () => {
    const { consumer, handler } = await startPaused();
    const closed = consumer.channel!;

    closed.emit('close');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(closed.ack).toHaveBeenCalledTimes(1);

    consumer.channel = undefined;
    await consumer.waitForConnect();
    consumer.deliver(delivery({ messageId: 'm-3' }));
    await vi.waitFor(() => expect(consumer.channel!.ack).toHaveBeenCalledTimes(1));
    expect(handler).toHaveBeenCalledTimes(2);
    expect(closed.ack).toHaveBeenCalledTimes(1);
  });
});

describe('MessageBus.publish', () => {
  it('refuses a payload its consumer would park, before it reaches the broker', async () => {
    const bus = new MessageBus({ url: 'amqp://test', logger: silent });
    await bus.start();

    await expect(
      bus.publish(ROUTING_KEY.ScanAnalyzed, { ...analyzed, scanId: 'not-a-uuid' }),
    ).rejects.toThrow('Published an invalid scan.analyzed payload');
    // A bug, so callers answer 500 and a handler parks it at once.
    await expect(
      bus.publish(ROUTING_KEY.ScanAnalyzed, { ...analyzed, scanId: 'not-a-uuid' }),
    ).rejects.toBeInstanceOf(NonRetryableError);
    expect(wrappers[0]!.publish).not.toHaveBeenCalled();
  });

  it('checks the payload against its EVENT_SCHEMAS entry, so every cap there applies', async () => {
    const bus = new MessageBus({ url: 'amqp://test', logger: silent });
    await bus.start();
    const check = vi.spyOn(EVENT_SCHEMAS[ROUTING_KEY.ScanAnalyzed], 'safeParse');

    await bus.publish(ROUTING_KEY.ScanAnalyzed, analyzed);

    expect(check).toHaveBeenCalledWith(analyzed);
    expect(wrappers[0]!.publish).toHaveBeenCalledTimes(1);
  });
});

describe('MessageBus.start', () => {
  it('fails, naming the channel, when the topology does not match the broker', async () => {
    setupError = Object.assign(new Error('PRECONDITION_FAILED - inequivalent arg x-queue-type'), {
      code: 406,
    });
    const bus = new MessageBus({ url: 'amqp://test', queue: QUEUE.StateManager, logger: silent });

    await expect(bus.start()).rejects.toThrow(/publisher.*PRECONDITION_FAILED/);
    expect(connection.close).toHaveBeenCalled();
  });

  it('fails when a setup throws on the client side, though the channel stays open', async () => {
    setupError = new TypeError('Cannot read properties of undefined');
    const bus = new MessageBus({ url: 'amqp://test', queue: QUEUE.StateManager, logger: silent });

    await expect(bus.start()).rejects.toThrow(/publisher.*Cannot read properties/);
  });

  it('keeps waiting through a setup error that a reconnect clears', async () => {
    // amqplib rejects a declare in flight with a plain Error when the connection drops.
    setupError = new Error('Channel ended, no reply will be forthcoming');
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const bus = new MessageBus({ url: 'amqp://test', queue: QUEUE.StateManager, logger });

    let settled = false;
    void bus.start().then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(settled).toBe(false);
    expect(connection.close).not.toHaveBeenCalled();
  });

  it('fails when the consumer channel setup is refused while consumers are registered', async () => {
    vi.spyOn(FakeWrapper.prototype, 'consume').mockImplementationOnce(async function (
      this: FakeWrapper,
    ) {
      this.emit('error', Object.assign(new Error('PRECONDITION_FAILED - x'), { code: 406 }));
    });
    const bus = new MessageBus({ url: 'amqp://test', queue: QUEUE.StateManager, logger: silent });
    bus.on(ROUTING_KEY.ScanAnalyzed, () => {});

    await expect(bus.start()).rejects.toThrow(/consumer.*PRECONDITION_FAILED/);
  });

  it('logs a channel error raised after start', async () => {
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const bus = new MessageBus({ url: 'amqp://test', queue: QUEUE.StateManager, logger });
    bus.on(ROUTING_KEY.ScanAnalyzed, () => {});
    await bus.start();

    wrappers[1]!.emit('error', new Error('NOT_FOUND - no queue'), { name: 'consumer' });

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/window\.state-manager.*NOT_FOUND/),
    );
  });
});

describe('MessageBus.isConnected', () => {
  it('is false while the publisher channel is closed, true once it reopens', async () => {
    const bus = new MessageBus({ url: 'amqp://test', logger: silent });
    await bus.start();
    const publisher = wrappers[0]!;
    expect(bus.isConnected()).toBe(true);

    publisher.channel!.emit('close');
    expect(bus.isConnected()).toBe(false);

    publisher.channel = undefined;
    await publisher.waitForConnect();
    expect(bus.isConnected()).toBe(true);
  });
});

describe('MessageBus.close', () => {
  it('stops consuming, waits for deliveries in flight, then closes the connection', async () => {
    const order: string[] = [];
    let finish!: () => void;
    const { bus, consumer } = await startConsumer(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    consumer.cancelAll.mockImplementation(async () => void order.push('cancel'));
    consumer.channel!.ack.mockImplementation(() => order.push('ack'));
    connection.close.mockImplementation(async () => void order.push('close'));
    consumer.deliver(delivery());

    const closing = bus.close();
    await vi.waitFor(() => expect(order).toEqual(['cancel']));
    finish();
    await closing;

    expect(order).toEqual(['cancel', 'ack', 'close']);
  });

  it('still waits for deliveries in flight when cancelling the consumers fails', async () => {
    const order: string[] = [];
    let finish!: () => void;
    const { bus, consumer } = await startConsumer(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    consumer.cancelAll.mockRejectedValue(new Error('Channel closed'));
    consumer.channel!.ack.mockImplementation(() => order.push('ack'));
    connection.close.mockImplementation(async () => void order.push('close'));
    consumer.deliver(delivery());

    const closing = bus.close();
    await new Promise((resolve) => setTimeout(resolve, 10));
    finish();
    await closing;

    expect(order).toEqual(['ack', 'close']);
  });

  it('closes within the drain limit when cancelling the consumers hangs', async () => {
    vi.useFakeTimers();
    try {
      const { bus, consumer } = await startConsumer();
      consumer.cancelAll.mockReturnValue(new Promise(() => {})); // a half-open connection

      const closing = bus.close();
      await vi.advanceTimersByTimeAsync(5_000);
      await closing;

      expect(connection.close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the connection even when cancelling the consumers fails', async () => {
    const { bus, consumer } = await startConsumer();
    consumer.cancelAll.mockRejectedValue(new Error('Channel closed'));

    await bus.close();

    expect(connection.close).toHaveBeenCalled();
  });
});
