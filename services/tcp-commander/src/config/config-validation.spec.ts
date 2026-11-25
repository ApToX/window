import { tcpCommanderConfig } from './tcp-commander.config.js';

describe('tcpCommanderConfig validation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['30000', '30000'],
    ['30000', '20000'],
  ])('refuses a presence lease that does not outlast the interval (%s, %s)', (interval, lease) => {
    vi.stubEnv('PRESENCE_INTERVAL_MS', interval);
    vi.stubEnv('PRESENCE_LEASE_MS', lease);

    expect(() => tcpCommanderConfig()).toThrow('PRESENCE_LEASE_MS');
  });

  it('has connection limits by default, and no idle timeout', () => {
    expect(tcpCommanderConfig()).toMatchObject({
      helloTimeoutMs: 10_000,
      idleTimeoutMs: 0,
      maxConnections: 10_000,
      stallTimeoutMs: 30_000,
    });
  });
});
