import { BadGatewayException, HttpException, Logger } from '@nestjs/common';
import type { GatewayConfig } from '../config/gateway.config.js';
import { UpstreamClient, withQuery } from './upstream.client.js';

describe('UpstreamClient', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const client = new UpstreamClient({ upstreamTimeoutMs: 1_000 } as GatewayConfig);

  beforeAll(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    fetchMock.mockReset();
  });

  const respond = (status: number, body: string) =>
    fetchMock.mockResolvedValue(new Response(body || null, { status }));

  it('returns the JSON body of a successful response', async () => {
    respond(200, '{"items":[],"total":0}');

    await expect(client.request('http://sm', '/endpoints')).resolves.toEqual({
      items: [],
      total: 0,
    });
  });

  it('relays the status and body of an upstream error', async () => {
    respond(400, '{"message":"bad sort"}');

    const error = await client.request('http://sm', '/endpoints').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(400);
    expect((error as HttpException).getResponse()).toEqual({ message: 'bad sort' });
  });

  it('answers 502 when the body is not JSON, e.g. a proxy error page', async () => {
    respond(502, '<html><body>Bad Gateway</body></html>');

    await expect(client.request('http://sm', '/endpoints')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('answers 502 when the service cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(client.request('http://sm', '/endpoints')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('accepts an empty body', async () => {
    respond(204, '');

    await expect(client.request('http://ha', '/malicious-hashes/x')).resolves.toBeUndefined();
  });
});

describe('withQuery', () => {
  it('rebuilds repeated and single parameters', () => {
    expect(withQuery('/endpoints', { page: '2', tag: ['a', 'b'] })).toBe(
      '/endpoints?page=2&tag=a&tag=b',
    );
    expect(withQuery('/endpoints', {})).toBe('/endpoints');
  });
});
