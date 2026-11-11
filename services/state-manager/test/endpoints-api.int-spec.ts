import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Database } from '@window/database';
import request from 'supertest';
import { stateManagerConfig } from '../src/config/state-manager.config.js';
import { EndpointsService } from '../src/endpoints/endpoints.service.js';
import { EndpointsController } from '../src/endpoints/endpoints.controller.js';
import { DATABASE } from '../src/database/database.constants.js';
import { ScansService } from '../src/scans/scans.service.js';
import { config, ENDPOINT, migratedDatabase, scanEvent } from './fixtures.js';

describe('GET /endpoints', () => {
  let app: INestApplication;
  let db: Database;

  beforeAll(async () => {
    db = await migratedDatabase();
    const scans = new ScansService(db);
    await scans.recordScan(scanEvent());
    await scans.recordScanRequest({
      commandId: 'c0000000-0000-4000-8000-000000000001',
      endpointUuid: ENDPOINT,
      requestedAt: '2026-11-02T10:01:00.000Z',
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [EndpointsController],
      providers: [
        EndpointsService,
        { provide: DATABASE, useValue: db },
        { provide: stateManagerConfig.KEY, useValue: config },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('lists endpoints with the requested page', async () => {
    const response = await request(app.getHttpServer())
      .get('/endpoints?page=1&pageSize=5&sortBy=threatsCount&sortDir=desc')
      .expect(200);

    expect(response.body).toMatchObject({ total: 1, page: 1, pageSize: 5 });
    expect(response.body.items[0]).toMatchObject({
      uuid: ENDPOINT,
      scanRequestedAt: '2026-11-02T10:01:00.000Z',
    });
  });

  it('rejects an unknown sort column', async () => {
    await request(app.getHttpServer()).get('/endpoints?sortBy=password').expect(400);
  });

  it('pages the threats of the last scan', async () => {
    const response = await request(app.getHttpServer())
      .get(`/endpoints/${ENDPOINT}/threats?page=1&pageSize=5`)
      .expect(200);

    expect(response.body).toEqual({ items: [], total: 0, page: 1, pageSize: 5 });
  });

  it.each(['page=0', 'pageSize=101', 'sortBy=hash'])('rejects threats query %s', async (query) => {
    await request(app.getHttpServer()).get(`/endpoints/${ENDPOINT}/threats?${query}`).expect(400);
  });

  it('answers 404 for the threats of an unknown endpoint', async () => {
    await request(app.getHttpServer())
      .get('/endpoints/11111111-1111-4111-8111-111111111111/threats')
      .expect(404);
  });
});
