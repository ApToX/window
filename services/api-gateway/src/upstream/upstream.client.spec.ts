import { EventEmitter } from 'node:events';
import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { Response as ExpressResponse } from 'express';
import type { GatewayConfig } from '../config/gateway.config.js';
import { UpstreamClient, withQuery } from './upstream.client.js';

describe('UpstreamClient', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const client = new UpstreamClient({ upstreamTimeoutMs: 1_000 } as GatewayConfig);

  beforeAll(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    fetchMock.mockReset();
  });

  const respond = (status: number, body: string) =>
    fetchMock.mockResolvedValue(
      new Response(body || null, {
        status,
        headers: body ? { 'content-type': 'application/json; charset=utf-8' } : {},
      }),
    );

  const clientResponse = () => {
    const res = Object.assign(new EventEmitter(), {
      writableFinished: false,
      setHeader: vi.fn(),
    });
    return res as unknown as ExpressResponse & { setHeader: ReturnType<typeof vi.fn> };
  };

  const get = (baseUrl: string, path: string, res = clientResponse()) =>
    client.request(baseUrl, path, {}, res);

  it('passes the JSON body of a successful response on as it came, as JSON', async () => {
    const body = '{"items":[{"hash":"\u00e9 \\"x\\""}],"total":1.5e+300}';
    respond(200, body);
    const res = clientResponse();

    await expect(get('http://sm', '/endpoints', res)).resolves.toBe(body);
    expect(res.setHeader).toHaveBeenCalledWith('content-type', 'application/json');
  });

  it('passes on a JSON body the upstream did not label as JSON', async () => {
    fetchMock.mockResolvedValue(
      new Response('{"total":0}', { status: 200, headers: { 'content-type': 'text/plain' } }),
    );

    await expect(get('http://sm', '/endpoints')).resolves.toBe('{"total":0}');
  });

  it('answers 502 for a successful status with a body that is not JSON', async () => {
    fetchMock.mockResolvedValue(
      new Response('<html>Sign in</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );

    await expect(get('http://sm', '/endpoints')).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('relays the status and body of an upstream error', async () => {
    respond(400, '{"message":"bad sort"}');

    const error = await get('http://sm', '/endpoints').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(400);
    expect((error as HttpException).getResponse()).toEqual({ message: 'bad sort' });
  });

  it('answers 502 when the body is not JSON, e.g. a proxy error page', async () => {
    respond(502, '<html><body>Bad Gateway</body></html>');

    await expect(get('http://sm', '/endpoints')).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('answers 502 when the service cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(get('http://sm', '/endpoints')).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('answers 504 when the service does not answer in time: a write may have committed', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'));

    const error = await client
      .request('http://tc', '/endpoints/x/scan', { method: 'POST' }, clientResponse())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GatewayTimeoutException);
    expect((error as HttpException).message).toMatch(/outcome is unknown.*refresh/i);
  });

  it('answers 504 when the body stops arriving in time after the headers', async () => {
    const stalled = new ReadableStream({
      start: (controller) =>
        controller.error(new DOMException('The operation timed out.', 'TimeoutError')),
    });
    fetchMock.mockResolvedValue(new Response(stalled, { status: 200 }));

    await expect(get('http://ha', '/malicious-hashes')).rejects.toBeInstanceOf(
      GatewayTimeoutException,
    );
  });

  it('answers 504 when the connection drops after the status arrived: the write may have run', async () => {
    const dropped = new ReadableStream(
      { pull: (controller) => controller.error(new TypeError('terminated')) },
      { highWaterMark: 0 },
    );
    fetchMock.mockResolvedValue(new Response(dropped, { status: 200 }));

    const error = await client
      .request('http://ha', '/malicious-hashes', { method: 'POST', body: '{}' }, clientResponse())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GatewayTimeoutException);
    expect((error as HttpException).message).toMatch(/outcome is unknown.*refresh/i);
  });

  it('answers 502 when a read breaks off after its status: nothing changed upstream', async () => {
    const dropped = new ReadableStream(
      { pull: (controller) => controller.error(new TypeError('terminated')) },
      { highWaterMark: 0 },
    );
    fetchMock.mockResolvedValue(new Response(dropped, { status: 200 }));

    await expect(get('http://sm', '/endpoints')).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('logs the stack trace of a failed request', async () => {
    const failure = new TypeError('fetch failed');
    fetchMock.mockRejectedValue(failure);

    await get('http://sm', '/endpoints').catch(() => undefined);

    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.any(String), failure.stack);
  });

  it('sends a JSON content type only with a body', async () => {
    respond(200, '{}');
    await get('http://sm', '/endpoints');
    respond(200, '{}');
    await client.request(
      'http://ha',
      '/malicious-hashes',
      { method: 'POST', body: '{}' },
      clientResponse(),
    );

    const headers = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers));
    expect(headers[0]!.has('content-type')).toBe(false);
    expect(headers[1]!.get('content-type')).toBe('application/json');
  });

  describe('with the client response', () => {
    it('relays Retry-After but not other upstream headers', async () => {
      fetchMock.mockResolvedValue(
        new Response('{"message":"busy"}', {
          status: 503,
          headers: { 'retry-after': '5', 'set-cookie': 'a=b' },
        }),
      );
      const res = clientResponse();

      await client.request('http://sm', '/endpoints', {}, res).catch(() => undefined);

      expect(res.setHeader).toHaveBeenCalledWith('retry-after', '5');
      expect(res.setHeader).toHaveBeenCalledTimes(1);
    });

    it('answers 502 when the client goes away while the body arrives', async () => {
      const res = clientResponse();
      const body = new ReadableStream(
        {
          // Runs only once the body is read, after fetch resolved.
          pull: (controller) => {
            res.emit('close');
            controller.error(new DOMException('This operation was aborted', 'AbortError'));
          },
        },
        { highWaterMark: 0 },
      );
      fetchMock.mockResolvedValue(new Response(body, { status: 200 }));

      await expect(client.request('http://sm', '/endpoints', {}, res)).rejects.toBeInstanceOf(
        BadGatewayException,
      );
    });

    it('aborts the upstream request when the client goes away', async () => {
      respond(200, '{}');
      const res = clientResponse();

      await client.request('http://sm', '/endpoints', {}, res);
      const signal = fetchMock.mock.calls[0]![1]!.signal!;
      expect(signal.aborted).toBe(false);
      res.emit('close');

      expect(signal.aborted).toBe(true);
    });
  });

  it('accepts an empty body', async () => {
    respond(204, '');

    const res = clientResponse();

    await expect(get('http://ha', '/malicious-hashes/x', res)).resolves.toBeUndefined();
    expect(res.setHeader).not.toHaveBeenCalled();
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
