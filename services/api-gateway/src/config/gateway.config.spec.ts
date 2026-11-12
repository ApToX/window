import { gatewayConfig } from './gateway.config.js';

describe('gatewayConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads numbers from the environment and falls back to defaults', () => {
    vi.stubEnv('PORT', '8000');
    vi.stubEnv('PUBLISH_TIMEOUT_MS', undefined);

    expect(gatewayConfig()).toMatchObject({ port: 8000, publishTimeoutMs: 5_000 });
  });

  it.each([
    ['PUBLISH_TIMEOUT_MS', '5s'],
    ['UPSTREAM_TIMEOUT_MS', '0'],
    ['PORT', ''],
    ['PORT', '70000'],
  ])('refuses to start with %s=%j', (name, value) => {
    vi.stubEnv(name, value);

    expect(() => gatewayConfig()).toThrow(name);
  });
});
