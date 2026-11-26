import { fetchEndpoints, fetchThreats, requestScan } from './api';

describe('endpoints api', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('encodes the endpoint uuid in the path', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({})));

    await fetchThreats('a/b?c', { page: 1, pageSize: 25 });
    await requestScan('a/b?c');

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/endpoints/a%2Fb%3Fc/threats?page=1&pageSize=25',
      expect.anything(),
    );
    expect(fetch).toHaveBeenNthCalledWith(2, '/api/endpoints/a%2Fb%3Fc/scan', expect.anything());
  });

  it("passes the query's abort signal on to fetch", async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({})));
    const query = new AbortController();

    await fetchEndpoints(
      { page: 1, pageSize: 20, sortBy: 'lastSeenAt', sortDir: 'desc' },
      query.signal,
    );
    query.abort();

    expect(fetch.mock.calls[0][1]!.signal!.aborted).toBe(true);
  });
});
