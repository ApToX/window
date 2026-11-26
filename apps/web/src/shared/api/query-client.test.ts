import { REQUEST_TIMEOUT_MS } from './http';
import { createQueryClient } from './query-client';

describe('createQueryClient', () => {
  it('gives up on a dead server within about 30 s', () => {
    const retry = createQueryClient().getDefaultOptions().queries?.retry;

    expect(retry).toBe(1);
    expect((Number(retry) + 1) * REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });
});
