import { type Database, migrate } from '@window/database';
import { createTestDatabase } from '@window/database/testing';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';

describe('commander migrations', () => {
  let db: Database;

  beforeEach(async () => {
    db = await createTestDatabase();
  });

  afterEach(async () => {
    await db.close();
  });

  it('merges the scans earlier versions queued per endpoint into the oldest one', async () => {
    await migrate(
      db,
      SCHEMA,
      MIGRATIONS.filter(({ id }) => id !== '002-one-open-scan-per-endpoint'),
    );
    for (const [id, createdAt] of [
      ['33333333-3333-4333-8333-333333333333', '2026-11-02T10:02:00Z'],
      ['11111111-1111-4111-8111-111111111111', '2026-11-02T10:00:00Z'],
      ['22222222-2222-4222-8222-222222222222', '2026-11-02T10:01:00Z'],
    ]) {
      await db.query(
        `INSERT INTO commander.commands (id, endpoint_uuid, type, payload, created_at)
         VALUES ($1, $2, 'scan', '{}', $3)`,
        [id, ENDPOINT, createdAt],
      );
    }

    await migrate(db, SCHEMA, MIGRATIONS);

    const { rows } = await db.query<{ id: string }>(
      `SELECT id::text AS id FROM commander.commands WHERE completed_at IS NULL`,
    );
    expect(rows).toEqual([{ id: '11111111-1111-4111-8111-111111111111' }]);
  });
});
