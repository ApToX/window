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

  it('reads rate limits, where 0 turns a limit off', () => {
    vi.stubEnv('SCAN_RESULTS_RATE_LIMIT', '0');
    vi.stubEnv('UI_WRITE_RATE_LIMIT', undefined);

    expect(gatewayConfig()).toMatchObject({
      rateLimit: { windowMs: 60_000, scanResults: 0, uiWrites: 120 },
    });
  });

  it.each([
    ['PUBLISH_TIMEOUT_MS', '5s'],
    ['UPSTREAM_TIMEOUT_MS', '0'],
    ['PORT', ''],
    ['PORT', '70000'],
    ['STATE_MANAGER_URL', 'state-manager:3001'],
    ['HASH_ANALYZER_URL', 'ftp://hash-analyzer'],
    ['TCP_COMMANDER_URL', 'http://tcp-commander:3003/internal'],
    ['SCAN_RESULTS_RATE_LIMIT', '-1'],
    ['RATE_LIMIT_WINDOW_MS', '0'],
  ])('refuses to start with %s=%j', (name, value) => {
    vi.stubEnv(name, value);

    expect(() => gatewayConfig()).toThrow(name);
  });
});
