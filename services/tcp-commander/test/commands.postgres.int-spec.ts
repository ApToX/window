import { type Database, migrate } from '@window/database';
import { createPostgresTestDatabase, POSTGRES_TEST_URL } from '@window/database/testing';
import { CommandsRepository } from '../src/commands/commands.repository.js';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';

describe.skipIf(!POSTGRES_TEST_URL)('CommandsRepository on a real Postgres', () => {
  let db: Database;
  let drop: () => Promise<void>;

  beforeEach(async () => {
    ({ db, drop } = await createPostgresTestDatabase(POSTGRES_TEST_URL!, 20));
    await migrate(db, SCHEMA, MIGRATIONS);
  });

  afterEach(async () => {
    await drop();
  });

  it('queues one scan when many requests for an endpoint race', async () => {
    const commands = new CommandsRepository(db);

    const results = await Promise.all(
      Array.from({ length: 20 }, () => commands.requestScan(ENDPOINT)),
    );

    expect(results.filter((result) => !result.alreadyPending)).toHaveLength(1);
    expect(new Set(results.map((result) => result.commandId)).size).toBe(1);
    const { rows } = await db.query<{ commands: number; announced: number }>(
      `SELECT (SELECT count(*)::int FROM commander.commands) AS commands,
              (SELECT count(*)::int FROM commander.outbox) AS announced`,
    );
    expect(rows[0]).toEqual({ commands: 1, announced: 1 });
  });
});
