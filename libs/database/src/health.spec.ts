import { createDatabasePing } from './health.js';

describe('createDatabasePing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves once SELECT 1 answers', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });

    await expect(createDatabasePing({ query })()).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledWith('SELECT 1');
  });

  it('passes on the database error', async () => {
    const query = vi.fn().mockRejectedValue(new Error('connection refused'));

    await expect(createDatabasePing({ query })()).rejects.toThrow('connection refused');
  });

  it('gives up after the timeout while Postgres does not answer', async () => {
    const ping = createDatabasePing(
      { query: vi.fn().mockReturnValue(new Promise(() => {})) },
      2_000,
    );

    const result = expect(ping()).rejects.toThrow('SELECT 1 timed out after 2000 ms');
    await vi.advanceTimersByTimeAsync(2_000);
    await result;
  });

  it('shares the query in flight, then starts a new one once it settled', async () => {
    let answer = (): void => undefined;
    const query = vi
      .fn()
      .mockReturnValueOnce(
        new Promise((resolve) => (answer = () => resolve({ rows: [], rowCount: 1 }))),
      )
      .mockResolvedValue({ rows: [], rowCount: 1 });
    const ping = createDatabasePing({ query }, 2_000);

    const first = expect(ping()).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(2_000);
    await first;
    const second = expect(ping()).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(2_000);
    await second;
    expect(query).toHaveBeenCalledTimes(1);

    answer();
    await vi.advanceTimersByTimeAsync(0);
    await expect(ping()).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
  });
});
