import { createQueryClient } from './query-client';

describe('createQueryClient', () => {
  it('retries a failed query once, so a dead server shows its error in about 30 s', () => {
    expect(createQueryClient().getDefaultOptions().queries?.retry).toBe(1);
  });
});
