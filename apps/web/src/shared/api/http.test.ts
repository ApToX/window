import { ApiError, request } from './http';

describe('request', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends query parameters and JSON bodies', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({ ok: true })));

    await expect(request('/things', { params: { page: 2 } })).resolves.toEqual({ ok: true });
    await request('/things', { method: 'POST', body: { name: 'x' } });

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/things?page=2',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/things',
      expect.objectContaining({ method: 'POST', body: '{"name":"x"}' }),
    );
  });

  it('aborts the fetch when the caller cancels, and on its own after a timeout', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({})));
    const caller = new AbortController();

    await request('/things', { signal: caller.signal });
    await request('/things');

    const [withCaller, withoutCaller] = fetch.mock.calls.map(([, init]) => init!.signal!);
    expect(withCaller.aborted).toBe(false);
    caller.abort();
    expect(withCaller.aborted).toBe(true);
    // Without a caller signal there is still one: the timeout.
    expect(withoutCaller).toBeInstanceOf(AbortSignal);
  });

  it('says the server did not answer in time when the request times out', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new DOMException('signal timed out', 'TimeoutError'),
    );

    await expect(request('/things')).rejects.toThrow('the server did not answer in time');
  });

  it('returns undefined for an empty response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    await expect(request('/things/1', { method: 'DELETE' })).resolves.toBeUndefined();
  });

  it('throws the server validation messages', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ statusCode: 400, message: ['hash must match', 'too long'] }, { status: 400 }),
    );

    const error = await request('/things').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, message: 'hash must match; too long' });
  });

  it.each([
    ['42', 'too many requests right now, try again in 42 s'],
    ['Wed, 21 Oct 2026 07:28:00 GMT', 'too many requests right now, try again shortly'],
  ])('says when to try again after a 429 with Retry-After %j', async (retryAfter, message) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json(
        { statusCode: 429, message: 'Too many requests, retry later' },
        { status: 429, headers: { 'retry-after': retryAfter } },
      ),
    );

    const error = await request('/things', { method: 'POST' }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 429, message });
  });
});
