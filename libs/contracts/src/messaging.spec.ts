import { EVENT_SCHEMAS } from './events.js';
import { BROADCAST_KEYS, ROUTING_KEY, SUBSCRIPTIONS } from './messaging.js';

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
