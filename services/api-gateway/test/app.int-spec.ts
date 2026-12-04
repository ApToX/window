import type { AddressInfo, Socket } from 'node:net';
import { connect } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { MessageBus } from '@window/messaging';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp, MAX_BODY_SIZE } from '../src/app.setup.js';
import { gatewayConfig, type GatewayConfig } from '../src/config/gateway.config.js';

describe('AppModule', () => {
  let app: NestExpressApplication;
  let started = false;
  const bus = {
    start: () => {
      started = true;
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
    isConnected: () => true,
    publish: () => Promise.resolve(),
  };

  beforeAll(async () => {
    vi.stubEnv('SCAN_RESULTS_RATE_LIMIT', '1');
    vi.stubEnv('TRUST_PROXY', 'loopback');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MessageBus)
      .useValue(bus)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      logger: false,
      bodyParser: false,
    });
    configureApp(app, app.get<GatewayConfig>(gatewayConfig.KEY));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  const report = (scanId: string) => ({
    scanId,
    endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
    hashes: ['44d88612fea8a8f36de82e1278abb02f'],
    nextExpectedAt: '2026-11-02T10:05:00Z',
  });

  it('starts the broker and is ready', async () => {
    expect(started).toBe(true);
    await request(app.getHttpServer()).get('/api/health/ready').expect(200);
  });

  it('limits scan reports per client address', async () => {
    const post = (ip: string, scanId: string) =>
      request(app.getHttpServer())
        .post('/api/scan-results')
        .set('X-Forwarded-For', ip)
        .send(report(scanId));

    await post('203.0.113.1', '11111111-1111-4111-8111-111111111111').expect(202);
    const refused = await post('203.0.113.1', '11111111-1111-4111-8111-111111111112').expect(429);
    expect(refused.headers['retry-after']).toBeDefined();
    await post('203.0.113.2', '11111111-1111-4111-8111-111111111113').expect(202);
  });

  const postRaw = (ip: string, body: string) =>
    request(app.getHttpServer())
      .post('/api/scan-results')
      .set('X-Forwarded-For', ip)
      .set('Content-Type', 'application/json')
      .send(body);
  const overSizeLimit = `{"hashes":"${'0'.repeat(3 * 1024 * 1024)}`;

  it('counts malformed reports toward the limit', async () => {
    const malformed = await postRaw('203.0.113.3', '{"scanId":').expect(400);
    expect(malformed.body).toMatchObject({ statusCode: 400, error: 'Bad Request' });
    await postRaw(
      '203.0.113.3',
      JSON.stringify(report('11111111-1111-4111-8111-111111111114')),
    ).expect(429);
  });

  it('refuses a report past the limit without parsing its body', async () => {
    await postRaw(
      '203.0.113.4',
      JSON.stringify(report('11111111-1111-4111-8111-111111111115')),
    ).expect(202);
    // Parsing this body would answer 400; the limit answers first.
    const refused = await postRaw('203.0.113.4', '{"scanId":').expect(429);
    expect(refused.headers['retry-after']).toBeDefined();
  });

  it('closes a request past the limit once its body passes the size limit', async () => {
    await postRaw(
      '203.0.113.6',
      JSON.stringify(report('11111111-1111-4111-8111-111111111117')),
    ).expect(202);
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const accepted = new Promise<Socket>((resolve) => server.once('connection', resolve));
    const body = Buffer.alloc(10 * 1024 * 1024, '0');
    const client = connect((server.address() as AddressInfo).port, '127.0.0.1');
    client.on('error', () => {});
    client.write(
      'POST /api/scan-results HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.6\r\n' +
        `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`,
    );
    client.write(body);
    const socket = await accepted;
    await new Promise((resolve) => socket.once('close', resolve));

    expect(socket.bytesRead).toBeLessThan(MAX_BODY_SIZE + 256 * 1024);
    client.destroy();
  });

  it('refuses a body over the size limit, and counts it', async () => {
    await postRaw('203.0.113.5', overSizeLimit).expect(413);
    await postRaw(
      '203.0.113.5',
      JSON.stringify(report('11111111-1111-4111-8111-111111111116')),
    ).expect(429);
  });
});

describe('AppModule with an invalid TRUST_PROXY', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses to boot', async () => {
    vi.stubEnv('TRUST_PROXY', 'nginx');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MessageBus)
      .useValue({ start: () => Promise.resolve(), close: () => Promise.resolve() })
      .compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>({
      logger: false,
      bodyParser: false,
    });

    expect(() => configureApp(app, app.get<GatewayConfig>(gatewayConfig.KEY))).toThrow(
      /invalid IP address: nginx/,
    );
    await app.close();
  });
});
