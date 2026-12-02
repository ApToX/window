import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { MaliciousHashesController } from '../src/malicious-hashes/malicious-hashes.controller.js';
import { MaliciousHashesService } from '../src/malicious-hashes/malicious-hashes.service.js';

describe('DELETE /malicious-hashes/:hash', () => {
  let app: INestApplication;
  const removeMaliciousHash = vi.fn().mockResolvedValue(undefined);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [MaliciousHashesController],
      providers: [{ provide: MaliciousHashesService, useValue: { removeMaliciousHash } }],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    removeMaliciousHash.mockClear();
  });

  it('passes a hash on lowercased', async () => {
    await request(app.getHttpServer())
      .delete(`/malicious-hashes/${'A'.repeat(32)}`)
      .expect(204);

    expect(removeMaliciousHash).toHaveBeenCalledWith('a'.repeat(32));
  });

  it('answers 404 for a non-hash without reaching the service', async () => {
    await request(app.getHttpServer()).delete('/malicious-hashes/not-a-hash').expect(404);

    expect(removeMaliciousHash).not.toHaveBeenCalled();
  });
});
