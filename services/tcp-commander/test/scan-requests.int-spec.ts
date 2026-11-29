import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { type Database, migrate, OutboxRelay } from '@window/database';
import { createInProcessDatabase } from '@window/database/testing';
import request from 'supertest';
import { CommandsRepository } from '../src/commands/commands.repository.js';
import { EndpointConnectionsService } from '../src/connections/endpoint-connections.service.js';
import { DATABASE } from '../src/database/database.constants.js';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';
import { ScanRequestsController } from '../src/scan-requests/scan-requests.controller.js';
import { ScanRequestsService } from '../src/scan-requests/scan-requests.service.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const OTHER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

describe('POST /endpoints/:uuid/scan', () => {
  let app: INestApplication;
  let db: Database;
  let commands: CommandsRepository;

  beforeAll(async () => {
    db = await createInProcessDatabase();
    await migrate(db, SCHEMA, MIGRATIONS);

    const moduleRef = await Test.createTestingModule({
      controllers: [ScanRequestsController],
      providers: [
        ScanRequestsService,
        CommandsRepository,
        { provide: DATABASE, useValue: db },
        // No endpoint is connected here: every scan waits for its endpoint.
        { provide: EndpointConnectionsService, useValue: { deliverPending: () => undefined } },
        { provide: OutboxRelay, useValue: { nudge: () => undefined } },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    commands = moduleRef.get(CommandsRepository);
  });

  afterAll(async () => {
    await app.close();
    await db.close();
  });

  function requestScan(uuid: string) {
    return request(app.getHttpServer()).post(`/endpoints/${uuid}/scan`);
  }

  it('stores one scan per endpoint while it waits, however often it is requested', async () => {
    const first = await requestScan(ENDPOINT.toUpperCase()).expect(202);
    expect(first.body).toEqual({ commandId: expect.any(String), alreadyPending: false });

    const again = await requestScan(ENDPOINT).expect(202);
    expect(again.body).toEqual({ commandId: first.body.commandId, alreadyPending: true });

    const other = await requestScan(OTHER).expect(202);
    expect(other.body.commandId).not.toBe(first.body.commandId);

    expect(await commands.findDueCommands(ENDPOINT, 0)).toHaveLength(1);
    expect(await commands.findDueCommands(OTHER, 0)).toHaveLength(1);

    // Each new scan, not a repeated request, is announced once.
    const { rows } = await db.query<{ message_id: string; payload: unknown }>(
      `SELECT message_id::text AS message_id, payload FROM commander.outbox
        WHERE routing_key = 'scan.requested' ORDER BY id`,
    );
    expect(rows).toEqual([
      {
        message_id: first.body.commandId,
        payload: {
          commandId: first.body.commandId,
          endpointUuid: ENDPOINT,
          requestedAt: expect.any(String),
        },
      },
      {
        message_id: other.body.commandId,
        payload: expect.objectContaining({ endpointUuid: OTHER }),
      },
    ]);
    const hints = await db.query<{ payload: unknown }>(
      `SELECT payload FROM commander.outbox WHERE routing_key = 'commands.pending' ORDER BY id`,
    );
    expect(hints.rows.map((row) => row.payload)).toEqual([
      { endpointUuid: ENDPOINT },
      { endpointUuid: OTHER },
    ]);
  });

  it('queues a new scan once the previous one was answered', async () => {
    const { body: answered } = await requestScan(ENDPOINT).expect(202);
    await commands.completeCommand(answered.commandId, ENDPOINT, 'scan');

    const { body: next } = await requestScan(ENDPOINT).expect(202);

    expect(next).toEqual({ commandId: expect.any(String), alreadyPending: false });
    expect(next.commandId).not.toBe(answered.commandId);
  });

  it('rejects an id that is not a UUID', async () => {
    await requestScan('not-a-uuid').expect(400);
  });
});
