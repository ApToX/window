import { randomUUID } from 'node:crypto';
import amqplib from 'amqplib';
import type { ChannelWrapper } from 'amqp-connection-manager';
import {
  CommunicationType,
  QUEUE,
  ROUTING_KEY,
  type ScanReceivedEvent,
  scanReceivedRoutingKey,
  SUBSCRIPTIONS,
} from '@window/contracts';
import { MessageBus } from '../src/message-bus.js';
import { NonRetryableError } from '../src/dispatcher.js';
import { declareTopology, parkingQueue, retryQueue } from '../src/topology.js';

/** Runs against a real broker: `docker compose up -d rabbitmq` and set RABBITMQ_URL. */
const url = process.env.RABBITMQ_URL;
const silent = { log: () => {}, warn: () => {}, error: () => {} };

const event = (scanId = randomUUID()): ScanReceivedEvent => ({
  scanId,
  endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
  hashes: ['44d88612fea8a8f36de82e1278abb02f'],
  nextExpectedAt: new Date().toISOString(),
  communicationType: CommunicationType.Rest,
  receivedAt: new Date().toISOString(),
});

describe.skipIf(!url)('MessageBus against RabbitMQ', () => {
  let publisher: MessageBus;
  let consumer: MessageBus | undefined;
  const others: MessageBus[] = [];

  beforeAll(async () => {
    publisher = new MessageBus({ url: url!, logger: silent });
    await publisher.start();

    const connection = await amqplib.connect(url!);
    const channel = await connection.createChannel();
    for (const queue of [QUEUE.StateManager, QUEUE.TcpCommander]) {
      const { consumerCount } = await channel.checkQueue(queue);
      if (consumerCount > 0) {
        await connection.close();
        // A running service would compete for the test's messages.
        throw new Error(
          `${queue} already has ${consumerCount} consumer(s). Run this against the broker alone ` +
            '(`npm run infra:up`), not the whole stack.',
        );
      }
      for (const name of [queue, retryQueue(queue), parkingQueue(queue)]) {
        await channel.purgeQueue(name);
      }
    }
    await connection.close();
  });

  afterEach(async () => {
    await consumer?.close();
    consumer = undefined;
    await Promise.all(others.splice(0).map((bus) => bus.close()));
  });

  afterAll(async () => {
    await publisher.close();
  });

  it('redelivers a message whose handler failed, through the retry queue', async () => {
    const attempts: number[] = [];
    const delivered = new Promise<void>((resolve) => {
      consumer = new MessageBus({ url: url!, queue: QUEUE.StateManager, logger: silent });
      consumer.on(ROUTING_KEY.ScanReceived, (_payload, meta) => {
        attempts.push(meta.attempt);
        if (meta.attempt === 0) {
          throw new Error('transient failure');
        }
        resolve();
      });
    });
    await consumer!.start();

    await publisher.publish(ROUTING_KEY.ScanReceived, event());
    await delivered;

    expect(attempts).toEqual([0, 1]);
  }, 20_000);

  it('parks a message that can never succeed', async () => {
    consumer = new MessageBus({ url: url!, queue: QUEUE.StateManager, logger: silent });
    consumer.on(ROUTING_KEY.ScanReceived, () => {
      throw new NonRetryableError('poison');
    });
    await consumer.start();

    const poison = event();
    await publisher.publish(ROUTING_KEY.ScanReceived, poison);

    expect(await waitForParked(poison.scanId)).toBe(true);
  }, 20_000);

  /**
   * Other runs or a dev stack may share the parking queue: any other message stays
   * unacknowledged, so closing the connection puts it back.
   */
  async function waitForParked(scanId: string): Promise<boolean> {
    const connection = await amqplib.connect(url!);
    const channel = await connection.createChannel();
    try {
      for (let i = 0; i < 150; i += 1) {
        const parked = await channel.get(parkingQueue(QUEUE.StateManager));
        if (parked && JSON.parse(parked.content.toString()).scanId === scanId) {
          channel.ack(parked);
          return true;
        }
        if (!parked) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      return false;
    } finally {
      await connection.close();
    }
  }

  it('parks a message once its retries are used up', async () => {
    const attempts: number[] = [];
    consumer = new MessageBus({
      url: url!,
      queue: QUEUE.StateManager,
      maxRetries: 1,
      logger: silent,
    });
    consumer.on(ROUTING_KEY.ScanReceived, (_payload, meta) => {
      attempts.push(meta.attempt);
      throw new Error('always fails');
    });
    await consumer.start();

    const failing = event();
    await publisher.publish(ROUTING_KEY.ScanReceived, failing);

    expect(await waitForParked(failing.scanId)).toBe(true);
    expect(attempts).toEqual([0, 1]);
  }, 30_000);

  it('retries through a dependency outage without using up attempts', async () => {
    const attempts: number[] = [];
    const done = new Promise<void>((resolve) => {
      consumer = new MessageBus({
        url: url!,
        queue: QUEUE.StateManager,
        maxRetries: 0,
        isDependencyOutage: (error) => (error as Error).message === 'db down',
        logger: silent,
      });
      consumer.on(ROUTING_KEY.ScanReceived, (_payload, meta) => {
        attempts.push(meta.attempt);
        if (attempts.length < 3) {
          throw new Error('db down');
        }
        resolve();
      });
    });
    await consumer!.start();

    await publisher.publish(ROUTING_KEY.ScanReceived, event());
    await done;

    // maxRetries 0 would have parked an ordinary failure at once.
    expect(attempts).toEqual([0, 0, 0]);
  }, 30_000);

  it('delivers a broadcast to every instance and drops one a handler failed', async () => {
    const received: Record<string, string[]> = { a: [], b: [] };
    const allReceived = new Promise<void>((resolve) => {
      for (const name of ['a', 'b']) {
        const bus = new MessageBus({ url: url!, queue: QUEUE.HashAnalyzer, logger: silent });
        bus.onBroadcast(ROUTING_KEY.HashesUpdated, ({ changedAt }) => {
          received[name]!.push(changedAt);
          if (received.a!.length >= 2 && received.b!.length >= 2) {
            resolve();
          }
          if (name === 'b') {
            throw new Error('reload failed');
          }
        });
        others.push(bus);
      }
    });
    await Promise.all(others.map((bus) => bus.start()));

    const first = new Date(Date.now() - 1_000).toISOString();
    const second = new Date().toISOString();
    await publisher.publish(ROUTING_KEY.HashesUpdated, { changedAt: first });
    await publisher.publish(ROUTING_KEY.HashesUpdated, { changedAt: second });
    await allReceived;

    // A redelivered first copy would reach b before the second one, which follows it in b's queue.
    expect(received).toEqual({ a: [first, second], b: [first, second] });
  }, 20_000);

  it('resumes consuming after its channel is closed by a channel-level error', async () => {
    const delivered = new Promise<void>((resolve) => {
      consumer = new MessageBus({ url: url!, queue: QUEUE.StateManager, logger: silent });
      consumer.on(ROUTING_KEY.ScanReceived, () => resolve());
    });
    await consumer!.start();

    // A failed passive declare (404) makes the broker close the channel. amqplib escalates the
    // unhandled channel error to the connection, and amqp-connection-manager reconnects.
    const wrapper = (consumer as unknown as { consumer: ChannelWrapper }).consumer;
    await expect(wrapper.checkQueue(`missing-${randomUUID()}`)).rejects.toThrow(/NOT_FOUND/);
    expect(consumer!.isConnected()).toBe(false);

    await publisher.publish(ROUTING_KEY.ScanReceived, event());
    await delivered;
    await vi.waitFor(() => expect(consumer!.isConnected()).toBe(true));
  }, 20_000);

  describe('routing of scan reports', () => {
    let connection: amqplib.ChannelModel;
    let channel: amqplib.ConfirmChannel;

    beforeEach(async () => {
      connection = await amqplib.connect(url!);
      channel = await connection.createConfirmChannel();
      await channel.purgeQueue(QUEUE.StateManager);
      await channel.purgeQueue(QUEUE.TcpCommander);
    });

    afterEach(async () => {
      await connection.close();
    });

    /** The scanIds waiting in a queue, in order, taken off it. */
    async function drain(queue: string): Promise<string[]> {
      const scanIds: string[] = [];
      for (;;) {
        const message = await channel.get(queue, { noAck: true });
        if (!message) {
          return scanIds;
        }
        expect(message.properties.type).toBe(ROUTING_KEY.ScanReceived);
        scanIds.push(JSON.parse(message.content.toString()).scanId);
      }
    }

    async function publishReport(report: ScanReceivedEvent): Promise<void> {
      await publisher.publish(ROUTING_KEY.ScanReceived, report, {
        routingKey: scanReceivedRoutingKey(report),
      });
    }

    it('sends an answer to both services and any other report to state-manager alone', async () => {
      const answer = { ...event(), commandId: randomUUID() };
      const scheduled = event();

      await publishReport(answer);
      await publishReport(scheduled);

      expect(await drain(QUEUE.StateManager)).toEqual([answer.scanId, scheduled.scanId]);
      expect(await drain(QUEUE.TcpCommander)).toEqual([answer.scanId]);
    });

    it('delivers any report published under scan.received to both services', async () => {
      const report = event();

      await publisher.publish(ROUTING_KEY.ScanReceived, report);

      expect(await drain(QUEUE.StateManager)).toEqual([report.scanId]);
      expect(await drain(QUEUE.TcpCommander)).toEqual([report.scanId]);
    });

    it('routes a scheduled report to state-manager after a service declares the topology without its binding', async () => {
      await declareTopology(channel, SUBSCRIPTIONS);
      const scheduled = event();

      await publishReport(scheduled);

      expect(await drain(QUEUE.StateManager)).toEqual([scheduled.scanId]);
      expect(await drain(QUEUE.TcpCommander)).toEqual([]);
    });

    it('hands a report routed past tcp-commander to the scan.received handler', async () => {
      const handled = new Promise<string>((resolve) => {
        consumer = new MessageBus({ url: url!, queue: QUEUE.StateManager, logger: silent });
        consumer.on(ROUTING_KEY.ScanReceived, (payload) => resolve(payload.scanId));
      });
      await consumer!.start();
      const scheduled = event();

      await publishReport(scheduled);

      await expect(handled).resolves.toBe(scheduled.scanId);
    }, 20_000);
  });
});
