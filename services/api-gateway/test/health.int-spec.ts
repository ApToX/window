import type { INestApplication } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import { MessageBus } from '@window/messaging';
import request from 'supertest';
import { HealthController } from '../src/health/health.controller.js';

describe('GET /api/health', () => {
  let app: INestApplication;
  const isConnected = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [TerminusModule.forRoot({ logger: false })],
      controllers: [HealthController],
      providers: [{ provide: MessageBus, useValue: { isConnected } }],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('is live without asking the broker', async () => {
    isConnected.mockReturnValue(false);

    await request(app.getHttpServer()).get('/api/health/live').expect(200).expect({
      status: 'ok',
      info: {},
      error: {},
      details: {},
    });
  });

  it('is ready only while the broker is connected', async () => {
    isConnected.mockReturnValue(true);
    const ready = await request(app.getHttpServer()).get('/api/health/ready').expect(200);
    expect(ready.body).toMatchObject({ status: 'ok', info: { rabbitmq: { status: 'up' } } });

    isConnected.mockReturnValue(false);
    const notReady = await request(app.getHttpServer()).get('/api/health/ready').expect(503);
    expect(notReady.body).toMatchObject({
      status: 'error',
      error: { rabbitmq: { status: 'down' } },
    });
  });
});
