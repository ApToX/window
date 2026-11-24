import type { INestApplication } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import { MessageBus } from '@window/messaging';
import request from 'supertest';
import { DATABASE } from '../src/database/database.constants.js';
import { HealthController } from '../src/health/health.controller.js';

describe('GET /health', () => {
  let app: INestApplication;
  const isConnected = vi.fn();
  const query = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [TerminusModule.forRoot({ logger: false })],
      controllers: [HealthController],
      providers: [
        { provide: MessageBus, useValue: { isConnected } },
        { provide: DATABASE, useValue: { query } },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('is live without checking any dependency', async () => {
    isConnected.mockReturnValue(false);
    query.mockRejectedValue(new Error('connection refused'));

    await request(app.getHttpServer()).get('/health/live').expect(200).expect({
      status: 'ok',
      info: {},
      error: {},
      details: {},
    });
  });

  it('is ready while Postgres and RabbitMQ are reachable', async () => {
    isConnected.mockReturnValue(true);
    query.mockResolvedValue({ rows: [], rowCount: 1 });

    const response = await request(app.getHttpServer()).get('/health/ready').expect(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      info: { database: { status: 'up' }, rabbitmq: { status: 'up' } },
    });
  });

  it('is not ready while Postgres is unreachable', async () => {
    isConnected.mockReturnValue(true);
    query.mockRejectedValue(new Error('connection refused'));

    const response = await request(app.getHttpServer()).get('/health/ready').expect(503);
    expect(response.body).toMatchObject({
      status: 'error',
      error: { database: { status: 'down', message: 'connection refused' } },
    });
  });

  it('is not ready, rather than hanging, while Postgres does not answer', async () => {
    isConnected.mockReturnValue(true);
    let answer = (): void => undefined;
    const stuck = new Promise((resolve) => (answer = () => resolve({ rows: [], rowCount: 1 })));
    query.mockClear().mockReturnValue(stuck);

    try {
      const response = await request(app.getHttpServer()).get('/health/ready').expect(503);
      expect(response.body).toMatchObject({
        status: 'error',
        error: { database: { status: 'down', message: 'SELECT 1 timed out after 2000 ms' } },
      });

      // Probes keep coming; they wait on the same query instead of piling more onto the pool.
      const next = await request(app.getHttpServer()).get('/health/ready').expect(503);
      expect(next.body).toMatchObject({
        error: { database: { status: 'down', message: 'SELECT 1 timed out after 2000 ms' } },
      });
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      answer();
      await stuck;
    }
  });

  it('gives up on a query stuck for over 30 s, so readiness returns once Postgres does', async () => {
    isConnected.mockReturnValue(true);
    query.mockClear().mockReturnValueOnce(new Promise(() => {}));
    query.mockResolvedValue({ rows: [], rowCount: 1 });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);

    try {
      await request(app.getHttpServer()).get('/health/ready').expect(503);
      clock.mockReturnValue(start + 30_001);

      await request(app.getHttpServer()).get('/health/ready').expect(200);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('is not ready while RabbitMQ is unreachable', async () => {
    isConnected.mockReturnValue(false);
    query.mockResolvedValue({ rows: [], rowCount: 1 });

    const response = await request(app.getHttpServer()).get('/health/ready').expect(503);
    expect(response.body).toMatchObject({
      status: 'error',
      error: { rabbitmq: { status: 'down' } },
    });
  });
});
