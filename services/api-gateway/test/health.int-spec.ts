import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MessageBus } from '@window/messaging';
import request from 'supertest';
import { HealthController } from '../src/health/health.controller.js';

describe('GET /api/health', () => {
  let app: INestApplication;
  const isConnected = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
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

  it('reports the gateway as live', async () => {
    await request(app.getHttpServer())
      .get('/api/health')
      .expect(200)
      .expect({ status: 'ok', service: 'api-gateway' });
  });

  it('reports ready only while the broker is connected', async () => {
    isConnected.mockReturnValue(true);
    await request(app.getHttpServer())
      .get('/api/health/ready')
      .expect(200)
      .expect({ status: 'ok', service: 'api-gateway', broker: 'connected' });

    isConnected.mockReturnValue(false);
    await request(app.getHttpServer())
      .get('/api/health/ready')
      .expect(503)
      .expect({ status: 'unavailable', service: 'api-gateway', broker: 'disconnected' });
  });
});
