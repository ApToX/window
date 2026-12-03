import * as api from './index.js';

describe('package entry point', () => {
  it('exports only the public surface, not the internals', () => {
    expect(Object.keys(api).sort()).toEqual([
      'MessageBus',
      'NonRetryableError',
      'RETRY_COUNT_HEADER',
      'RETRY_DELAY_MS',
      'parkingQueue',
      'retryQueue',
    ]);
  });
});
