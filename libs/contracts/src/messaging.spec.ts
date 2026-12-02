import { EVENT_SCHEMAS, MAX_PRESENT_CONNECTIONS } from './events.js';
import {
  BINDINGS,
  BROADCAST_KEYS,
  QUEUE,
  ROUTING_KEY,
  SCHEDULED_SCAN_KEY,
  scanReceivedRoutingKey,
  SUBSCRIPTIONS,
} from './messaging.js';
import { MAX_SCAN_HASHES } from './validation.js';

const routingKeys = Object.values(ROUTING_KEY);
const bound = new Set(Object.values(SUBSCRIPTIONS).flat());

describe('messaging topology', () => {
  it.each(routingKeys.filter((key) => !BROADCAST_KEYS.includes(key)))(
    '%s is bound to at least one work queue, so it is never unroutable',
    (key) => {
      expect(bound.has(key)).toBe(true);
    },
  );

  it.each(BROADCAST_KEYS)('%s goes only to the broadcast exchange', (key) => {
    expect(bound.has(key)).toBe(false);
  });

  it('has a payload schema for every routing key', () => {
    expect(Object.keys(EVENT_SCHEMAS).sort()).toEqual([...routingKeys].sort());
  });

  it('routes a report that answers a command by scan.received, and any other by its own key', () => {
    expect(scanReceivedRoutingKey({ commandId: '7c9e6679-7425-40de-944b-e07fc1f90ae7' })).toBe(
      ROUTING_KEY.ScanReceived,
    );
    expect(scanReceivedRoutingKey({})).toBe(SCHEDULED_SCAN_KEY);
  });

  it.each(Object.values(QUEUE))(
    '%s receives reports that answer no command only if it needs every scan.received',
    (queue) => {
      const needsEveryReport =
        SUBSCRIPTIONS[queue].includes(ROUTING_KEY.ScanReceived) && queue !== QUEUE.TcpCommander;
      expect(BINDINGS[queue].includes(SCHEDULED_SCAN_KEY)).toBe(needsEveryReport);
      expect(BINDINGS[queue]).toEqual(expect.arrayContaining([...SUBSCRIPTIONS[queue]]));
    },
  );
});

describe('event payload limits', () => {
  const uuid = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
  const at = '2026-11-02T10:00:00.000Z';

  it('rejects a hash list longer than one scan report may carry', () => {
    const hashes = Array.from({ length: MAX_SCAN_HASHES + 1 }, (_, i) =>
      i.toString(16).padStart(32, '0'),
    );

    const result = EVENT_SCHEMAS[ROUTING_KEY.ScanPersisted].safeParse({
      scanId: uuid,
      endpointUuid: uuid,
      hashes,
    });

    expect(result.success).toBe(false);
  });

  it('accepts a stored hash of a non-standard length', () => {
    const result = EVENT_SCHEMAS[ROUTING_KEY.ThreatsDetected].safeParse({
      commandId: uuid,
      scanId: uuid,
      endpointUuid: uuid,
      hashes: ['a'.repeat(50)],
    });

    expect(result.success).toBe(true);
  });

  it('rejects more elimination results than one scan report may carry', () => {
    const result = EVENT_SCHEMAS[ROUTING_KEY.EliminationReported].safeParse({
      commandId: uuid,
      scanId: uuid,
      endpointUuid: uuid,
      results: Array.from({ length: MAX_SCAN_HASHES + 1 }, (_, i) => ({
        hash: i.toString(16).padStart(32, '0'),
        status: 'eliminated',
      })),
      receivedAt: at,
    });

    expect(result.success).toBe(false);
  });

  it('rejects a connections.present listing more than MAX_PRESENT_CONNECTIONS', () => {
    const connection = { endpointUuid: uuid, connectionId: uuid };

    const result = EVENT_SCHEMAS[ROUTING_KEY.ConnectionsPresent].safeParse({
      at,
      connectedUntil: at,
      connections: Array.from({ length: MAX_PRESENT_CONNECTIONS + 1 }, () => connection),
    });

    expect(result.success).toBe(false);
  });
});
