import type { ExecutionContext } from '@nestjs/common';
import type { ThrottlerOptions } from '@nestjs/throttler';
import type { GatewayConfig } from '../config/gateway.config.js';
import { throttlerOptions } from './rate-limit.js';

const context = (method: string, path: string) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ method, path }) }) }) as ExecutionContext;

function throttler(scanResults: number, uiWrites: number): ThrottlerOptions {
  const options = throttlerOptions({
    rateLimit: { windowMs: 60_000, scanResults, uiWrites },
  } as GatewayConfig);
  if (Array.isArray(options)) {
    throw new Error('expected options with throttlers');
  }
  return options.throttlers[0];
}

describe('throttlerOptions', () => {
  it('gives scan reports and UI writes their own limits', () => {
    const { limit, ttl } = throttler(600, 120);
    const resolve = limit as (context: ExecutionContext) => number;

    expect(ttl).toBe(60_000);
    expect(resolve(context('POST', '/api/scan-results'))).toBe(600);
    expect(resolve(context('POST', '/api/endpoints/x/scan'))).toBe(120);
    expect(resolve(context('DELETE', '/api/malicious-hashes/abc'))).toBe(120);
  });

  it('never counts reads, and a limit of 0 is off', () => {
    const skipIf = throttler(600, 0).skipIf!;

    expect(skipIf(context('GET', '/api/scan-results'))).toBe(true);
    expect(skipIf(context('OPTIONS', '/api/endpoints'))).toBe(true);
    expect(skipIf(context('POST', '/api/scan-results'))).toBe(false);
    expect(skipIf(context('POST', '/api/malicious-hashes'))).toBe(true);
  });

  it('counts all UI writes of an address against one budget', () => {
    const generateKey = throttler(600, 600).generateKey!;

    expect(generateKey(context('POST', '/api/endpoints/x/scan'), '203.0.113.1', 'default')).toBe(
      generateKey(context('DELETE', '/api/malicious-hashes/abc'), '203.0.113.1', 'default'),
    );
    expect(generateKey(context('POST', '/api/scan-results'), '203.0.113.1', 'default')).not.toBe(
      generateKey(context('POST', '/api/endpoints/x/scan'), '203.0.113.1', 'default'),
    );
  });
});
