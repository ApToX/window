import type { ConsumeMessage } from 'amqplib';
import { QUEUE, ROUTING_KEY, type ScanAnalyzedEvent } from '@window/contracts';
import { Dispatcher, NonRetryableError } from './dispatcher.js';
import { validated } from './registration.js';
import { FakeMessageBus } from './testing.js';

const SCAN = '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f';
const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const HASH = 'a'.repeat(32);
const analyzed: ScanAnalyzedEvent = {
  scanId: SCAN,
  endpointUuid: ENDPOINT,
  maliciousHashes: [HASH],
};

describe('event payload validation', () => {
  it('hands the handler a valid payload, normalized', async () => {
    const bus = new FakeMessageBus(QUEUE.StateManager);
    const handler = vi.fn();
    bus.on(ROUTING_KEY.ScanAnalyzed, handler);

    await bus.deliver(ROUTING_KEY.ScanAnalyzed, {
      ...analyzed,
      endpointUuid: ENDPOINT.toUpperCase(),
    });

    expect(handler).toHaveBeenCalledWith(analyzed, expect.anything());
  });

  it('ignores fields it does not know, so producers can add optional ones first', async () => {
    const bus = new FakeMessageBus(QUEUE.StateManager);
    const handler = vi.fn();
    bus.on(ROUTING_KEY.ScanAnalyzed, handler);

    await bus.deliver(ROUTING_KEY.ScanAnalyzed, {
      ...analyzed,
      addedLater: 1,
    } as ScanAnalyzedEvent);

    expect(handler).toHaveBeenCalledWith(analyzed, expect.anything());
  });

  it('delivers the payload as JSON on the wire, like the real bus', async () => {
    const bus = new FakeMessageBus(QUEUE.StateManager);
    const handler = vi.fn();
    bus.on(ROUTING_KEY.ScanAnalyzed, handler);

    // Only serialization turns this into the string the schema expects.
    const serializesToId = { toJSON: () => SCAN } as unknown as string;
    await bus.deliver(ROUTING_KEY.ScanAnalyzed, { ...analyzed, scanId: serializesToId });

    expect(handler).toHaveBeenCalledWith(analyzed, expect.anything());
  });

  it('refuses an invalid payload as non-retryable, naming every problem', async () => {
    const bus = new FakeMessageBus(QUEUE.StateManager);
    const handler = vi.fn();
    bus.on(ROUTING_KEY.ScanAnalyzed, handler);

    const delivery = bus.deliver(ROUTING_KEY.ScanAnalyzed, {
      scanId: 'not-a-uuid',
      endpointUuid: ENDPOINT,
    } as unknown as ScanAnalyzedEvent);

    await expect(delivery).rejects.toBeInstanceOf(NonRetryableError);
    await expect(delivery).rejects.toThrow(
      'invalid scan.analyzed payload: scanId must be a UUID; maliciousHashes',
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('parks an invalid message instead of retrying it', async () => {
    const channel = { ack: vi.fn(), nack: vi.fn(), retry: vi.fn() };
    const handlers = new Map([
      [ROUTING_KEY.ScanAnalyzed, validated(ROUTING_KEY.ScanAnalyzed, vi.fn())],
    ]);
    const dispatcher = new Dispatcher(channel, handlers, 10, {
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    const message = {
      content: Buffer.from(JSON.stringify({ scanId: SCAN })),
      fields: { routingKey: ROUTING_KEY.ScanAnalyzed },
      properties: { type: ROUTING_KEY.ScanAnalyzed, headers: {} },
    } as unknown as ConsumeMessage;

    await expect(dispatcher.dispatch(message)).resolves.toBe('parked');
    expect(channel.retry).not.toHaveBeenCalled();
  });

  it('refuses a handler for a key the queue is not bound to, like the real bus', () => {
    const bus = new FakeMessageBus(QUEUE.HashAnalyzer);

    expect(() => bus.on(ROUTING_KEY.ScanAnalyzed, vi.fn())).toThrow(
      'window.hash-analyzer is not subscribed to scan.analyzed',
    );
    expect(() => bus.onBroadcast(ROUTING_KEY.ScanAnalyzed, vi.fn())).toThrow(
      'scan.analyzed is not a broadcast routing key',
    );
  });
});

describe('FakeMessageBus.publish', () => {
  it('records a valid event', async () => {
    const bus = new FakeMessageBus();

    await bus.publish(ROUTING_KEY.ScanAnalyzed, analyzed, { messageId: 'm' });

    expect(bus.payloads(ROUTING_KEY.ScanAnalyzed)).toEqual([analyzed]);
  });

  it('fails the test when a producer publishes an event its consumer would park', async () => {
    const bus = new FakeMessageBus();

    await expect(
      bus.publish(ROUTING_KEY.ScanAnalyzed, { ...analyzed, scanId: 's-1' }),
    ).rejects.toThrow('Published an invalid scan.analyzed payload');
    expect(bus.published).toEqual([]);
  });
});
