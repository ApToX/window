import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { CommunicationType, ROUTING_KEY } from '@window/contracts';
import { MessageBus } from '@window/messaging';
import request from 'supertest';
import { configureApp } from '../src/app.setup.js';
import { gatewayConfig, type GatewayConfig } from '../src/config/gateway.config.js';
import { EndpointsController } from '../src/endpoints/endpoints.controller.js';
import { EventPublisher } from '../src/messaging/event-publisher.service.js';
import { ScanResultsController } from '../src/scan-results/scan-results.controller.js';
import { UpstreamClient } from '../src/upstream/upstream.client.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const SCAN = '11111111-1111-4111-8111-111111111111';
const COMMAND = '22222222-2222-4222-8222-222222222222';

describe('api-gateway', () => {
  let app: NestExpressApplication;
  let upstream: Server;
  let upstreamRequests: string[];
  const publish = vi.fn();

  beforeAll(async () => {
    // Stands in for the internal APIs of state-manager and tcp-commander.
    upstreamRequests = [];
    upstream = createServer((req, res) => {
      upstreamRequests.push(`${req.method} ${req.url ?? ''}`);
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') {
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
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ScanResultsController, EndpointsController],
      providers: [
        EventPublisher,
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

    await request(app.getHttpServer()).get('/api/endpoints?sortBy=bogus').expect(400);
  });

  it('forwards the threats page query and relays upstream errors', async () => {
    await request(app.getHttpServer())
      .get(`/api/endpoints/${ENDPOINT}/threats?page=3&pageSize=50`)
      .expect(200)
      .expect({ items: [], total: 0 });
    expect(upstreamRequests.at(-1)).toBe(`GET /endpoints/${ENDPOINT}/threats?page=3&pageSize=50`);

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
});
