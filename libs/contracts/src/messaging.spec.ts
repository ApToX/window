import { EVENT_SCHEMAS } from './events.js';
import {
  BINDINGS,
  BROADCAST_KEYS,
  QUEUE,
  ROUTING_KEY,
  SCHEDULED_SCAN_KEY,
  scanReceivedRoutingKey,
  SUBSCRIPTIONS,
} from './messaging.js';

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
