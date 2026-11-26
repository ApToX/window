import { formatRelative, isPast, shorten } from './format';

describe('format', () => {
  const now = Date.parse('2026-11-03T12:00:00.000Z');

  it('formats past and future times relative to now', () => {
    expect(formatRelative('2026-11-03T11:55:00.000Z', now)).toMatch(/5 minutes ago/);
    expect(formatRelative('2026-11-03T14:00:00.000Z', now)).toMatch(/in 2 hours/);
    expect(formatRelative('2026-11-03T12:00:00.000Z', now)).toMatch(/now/);
    // useNow's clock can lag by under a second; a time just set must not read "in 1 second".
    expect(formatRelative('2026-11-03T12:00:00.900Z', now)).toMatch(/now/);
  });

  it('tells whether a time has passed', () => {
    expect(isPast('2026-11-03T11:59:59.000Z', now)).toBe(true);
    expect(isPast('2026-11-03T12:00:01.000Z', now)).toBe(false);
  });

  it('shortens long identifiers only', () => {
    expect(shorten('0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f')).toBe('0b3f2d4e…5e6f');
    expect(shorten('short')).toBe('short');
  });
});
