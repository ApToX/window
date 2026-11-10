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
});
