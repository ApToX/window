import { randomUUID } from 'node:crypto';
import amqplib from 'amqplib';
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

    const connection = await amqplib.connect(url!);
    const channel = await connection.createChannel();
    let parked: amqplib.GetMessage | false = false;
    for (let i = 0; i < 50 && !parked; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      parked = await channel.get(parkingQueue(QUEUE.StateManager), { noAck: true });
    }
    await connection.close();

    expect(parked && JSON.parse(parked.content.toString()).scanId).toBe(poison.scanId);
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
