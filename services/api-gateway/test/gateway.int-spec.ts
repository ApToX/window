import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { CommunicationType, ROUTING_KEY } from '@window/contracts';
import { MessageBus } from '@window/messaging';
import request from 'supertest';
import { configureApp } from '../src/app.setup.js';
import { gatewayConfig, type GatewayConfig } from '../src/config/gateway.config.js';
import { EndpointsController } from '../src/endpoints/endpoints.controller.js';
import { MaliciousHashesController } from '../src/malicious-hashes/malicious-hashes.controller.js';
import { ScanResultsController } from '../src/scan-results/scan-results.controller.js';
import { UpstreamClient } from '../src/upstream/upstream.client.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const SCAN = '11111111-1111-4111-8111-111111111111';
const COMMAND = '22222222-2222-4222-8222-222222222222';
const HASH = '44d88612fea8a8f36de82e1278abb02f';

describe('api-gateway', () => {
  let app: NestExpressApplication;
  let upstream: Server;
  let upstreamRequests: string[];
  let upstreamBodies: string[];
  const publish = vi.fn();

  beforeAll(async () => {
    // Stands in for the internal APIs of state-manager, hash-analyzer and tcp-commander.
    upstreamRequests = [];
    upstreamBodies = [];
    upstream = createServer(async (req, res) => {
      upstreamRequests.push(`${req.method} ${req.url ?? ''}`);
      let body = '';
      for await (const chunk of req) body += String(chunk);
      upstreamBodies.push(body);
      if (req.url?.includes('slow=1')) await new Promise((resolve) => setTimeout(resolve, 100));
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/malicious-hashes')) {
        hashAnalyzer(req.method ?? '', req.url, body, res);
      } else if (req.method === 'POST') {
        res.writeHead(202).end(JSON.stringify({ commandId: COMMAND, alreadyPending: false }));
      } else if (req.url?.includes('sortBy=bogus')) {
        res.writeHead(400).end(JSON.stringify({ message: 'bad sort' }));
      } else {
        res.writeHead(200).end(JSON.stringify({ items: [], total: 0 }));
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const config: GatewayConfig = {
      port: 0,
      rabbitmqUrl: '',
      stateManagerUrl: upstreamUrl,
      hashAnalyzerUrl: upstreamUrl,
      tcpCommanderUrl: upstreamUrl,
      webOrigin: '',
      publishTimeoutMs: 100,
      upstreamTimeoutMs: 1_000,
      trustProxy: undefined,
      rateLimit: { windowMs: 60_000, scanResults: 0, uiWrites: 0 },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ScanResultsController, EndpointsController, MaliciousHashesController],
      providers: [
        UpstreamClient,
        { provide: gatewayConfig.KEY, useValue: config },
        { provide: MessageBus, useValue: { publish } },
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(app, config);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await new Promise((resolve) => upstream.close(resolve));
  });

  beforeEach(() => {
    publish.mockReset().mockResolvedValue(undefined);
  });

  const report = {
    scanId: SCAN,
    endpointUuid: ENDPOINT,
    hashes: ['44D88612FEA8A8F36DE82E1278ABB02F', '44d88612fea8a8f36de82e1278abb02f'],
    nextExpectedAt: '2026-11-02T10:05:00Z',
  };

  it('answers 202 once the scan result is confirmed by the broker', async () => {
    await request(app.getHttpServer())
      .post('/api/scan-results')
      .send(report)
      .expect(202)
      .expect({ accepted: true, scanId: SCAN });

    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.ScanReceived,
      expect.objectContaining({
        scanId: SCAN,
        hashes: ['44d88612fea8a8f36de82e1278abb02f'],
        communicationType: CommunicationType.Rest,
        nextExpectedAt: '2026-11-02T10:05:00.000Z',
      }),
      { messageId: `scan:${SCAN}` },
    );
  });

  it('passes on the scan command a report answers', async () => {
    await request(app.getHttpServer())
      .post('/api/scan-results')
      .send({ ...report, commandId: COMMAND.toUpperCase() })
      .expect(202);

    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.ScanReceived,
      expect.objectContaining({ scanId: SCAN, commandId: COMMAND }),
      expect.anything(),
    );
  });

  it('requires the endpoint to identify each report, so a retry is never counted twice', async () => {
    const withoutId = { ...report, scanId: undefined };

    await request(app.getHttpServer()).post('/api/scan-results').send(withoutId).expect(400);

    expect(publish).not.toHaveBeenCalled();
  });

  it('accepts the largest valid report, so the body limit never refuses one validation allows', async () => {
    const sha512 = (i: number) => i.toString(16).padStart(128, '0');
    const hashes = Array.from({ length: 10_000 }, (_, i) => sha512(i));

    await request(app.getHttpServer())
      .post('/api/scan-results')
      .send({ ...report, hashes })
      .expect(202);
    await request(app.getHttpServer())
      .post('/api/scan-results')
      .send({ ...report, hashes: [...hashes, sha512(10_000)] })
      .expect(400);
  });

  it('answers 503 when the broker cannot confirm, so the endpoint retries', async () => {
    publish.mockRejectedValue(new Error('timeout'));

    await request(app.getHttpServer()).post('/api/scan-results').send(report).expect(503);
  });

  it('rejects a malformed scan result without publishing it', async () => {
    await request(app.getHttpServer())
      .post('/api/scan-results')
      .send({ ...report, endpointUuid: 'not-a-uuid', hashes: ['xyz'] })
      .expect(400);

    expect(publish).not.toHaveBeenCalled();
  });

  it('forwards the endpoint list query and relays upstream errors', async () => {
    await request(app.getHttpServer())
      .get('/api/endpoints?page=2&sortBy=state&sortDir=asc')
      .expect(200)
      .expect({ items: [], total: 0 });
    expect(upstreamRequests.at(-1)).toBe('GET /endpoints?page=2&sortBy=state&sortDir=asc');

    await request(app.getHttpServer())
      .get('/api/endpoints?state=active&state=unstable')
      .expect(200);
    expect(upstreamRequests.at(-1)).toBe('GET /endpoints?state=active&state=unstable');

    await request(app.getHttpServer()).get('/api/endpoints?sortBy=bogus').expect(400);
  });

  it('answers a proxied read as JSON with an ETag, and 304 when the client has it', async () => {
    const first = await request(app.getHttpServer())
      .get('/api/endpoints')
      .expect(200)
      .expect('content-type', 'application/json; charset=utf-8')
      .expect({ items: [], total: 0 });
    const etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^W\/"/);

    await request(app.getHttpServer())
      .get('/api/endpoints')
      .set('if-none-match', etag)
      .expect(304)
      .expect('etag', etag);
  });

  it('answers identical reads in flight from one upstream request, each with its own ETag check', async () => {
    const url = '/api/endpoints?page=7&slow=1';
    const { headers } = await request(app.getHttpServer()).get(url).expect(200);
    const etag = headers['etag'] as string;
    const sent = upstreamRequests.length;

    const [fresh, cached] = await Promise.all([
      request(app.getHttpServer()).get(url),
      request(app.getHttpServer()).get(url).set('if-none-match', etag),
    ]);

    expect(fresh.status).toBe(200);
    expect(fresh.headers['etag']).toBe(etag);
    expect(fresh.body).toEqual({ items: [], total: 0 });
    expect(cached.status).toBe(304);
    expect(upstreamRequests.length).toBe(sent + 1);
  });

  it('forwards the threats page query and relays upstream errors', async () => {
    await request(app.getHttpServer())
      .get(`/api/endpoints/${ENDPOINT}/threats?page=3&pageSize=50`)
      .expect(200)
      .expect({ items: [], total: 0 });
    expect(upstreamRequests.at(-1)).toBe(`GET /endpoints/${ENDPOINT}/threats?page=3&pageSize=50`);

    await request(app.getHttpServer())
      .get(`/api/endpoints/${ENDPOINT.toUpperCase()}/threats`)
      .expect(200);
    expect(upstreamRequests.at(-1)).toBe(`GET /endpoints/${ENDPOINT}/threats`);

    await request(app.getHttpServer())
      .get(`/api/endpoints/${ENDPOINT}/threats?sortBy=bogus`)
      .expect(400);
    await request(app.getHttpServer()).get('/api/endpoints/not-a-uuid/threats').expect(400);
  });

  it('has tcp-commander queue a scan for an endpoint', async () => {
    await request(app.getHttpServer())
      .post(`/api/endpoints/${ENDPOINT.toUpperCase()}/scan`)
      .expect(202)
      .expect({ commandId: COMMAND, alreadyPending: false });

    expect(upstreamRequests.at(-1)).toBe(`POST /endpoints/${ENDPOINT}/scan`);
    expect(publish).not.toHaveBeenCalled();
  });

  describe('malicious hashes (hash-analyzer)', () => {
    it('forwards the list query', async () => {
      await request(app.getHttpServer())
        .get('/api/malicious-hashes?page=2&pageSize=10')
        .expect(200)
        .expect({ items: [], total: 0 });

      expect(upstreamRequests.at(-1)).toBe('GET /malicious-hashes?page=2&pageSize=10');
    });

    it('forwards a new hash as sent and returns what hash-analyzer stored', async () => {
      const sent = { hash: HASH.toUpperCase(), description: 'EICAR' };

      await request(app.getHttpServer())
        .post('/api/malicious-hashes')
        .send(sent)
        .expect(201)
        .expect({ hash: HASH, description: 'EICAR' });

      expect(JSON.parse(upstreamBodies.at(-1)!)).toEqual(sent);
    });

    it("relays hash-analyzer's 400 with its messages, which the UI shows", async () => {
      await request(app.getHttpServer())
        .post('/api/malicious-hashes')
        .send({ hash: 'xyz' })
        .expect(400)
        .expect(INVALID_HASH);
    });

    it('deletes a hash with 204, and relays 404 for an unknown one', async () => {
      await request(app.getHttpServer()).delete(`/api/malicious-hashes/${HASH}`).expect(204);
      expect(upstreamRequests.at(-1)).toBe(`DELETE /malicious-hashes/${HASH}`);

      await request(app.getHttpServer())
        .delete(`/api/malicious-hashes/${'b'.repeat(32)}`)
        .expect(404);
    });
  });
});

const INVALID_HASH = {
  statusCode: 400,
  message: ['hash must be a hex hash of 32, 40, 56, 64, 96 or 128 characters'],
  error: 'Bad Request',
};

/** Stands in for hash-analyzer's malicious-hashes API, which stores only HASH. */
function hashAnalyzer(method: string, url: string, body: string, res: ServerResponse): void {
  if (method === 'GET') {
    res.writeHead(200).end(JSON.stringify({ items: [], total: 0 }));
  } else if (method === 'POST') {
    const { hash, description } = JSON.parse(body) as { hash: string; description?: string };
    if (hash.toLowerCase() !== HASH) {
      res.writeHead(400).end(JSON.stringify(INVALID_HASH));
      return;
    }
    res.writeHead(201).end(JSON.stringify({ hash: HASH, description }));
  } else if (url === `/malicious-hashes/${HASH}`) {
    res.writeHead(204).end();
  } else {
    res.writeHead(404).end(JSON.stringify({ statusCode: 404, message: 'Not Found' }));
  }
}
