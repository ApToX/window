import { EVENT_SCHEMAS, MAX_PRESENT_CONNECTIONS } from './events.js';
import { BROADCAST_KEYS, ROUTING_KEY, SUBSCRIPTIONS } from './messaging.js';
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

  it('accepts a hash stored before only standard lengths were accepted', () => {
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
