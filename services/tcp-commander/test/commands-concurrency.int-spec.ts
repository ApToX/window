import { type Database, migrate } from '@window/database';
import { createServerDatabase, POSTGRES_SERVER_URL } from '@window/database/testing';
import { CommandsRepository } from '../src/commands/commands.repository.js';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';

describe.skipIf(!POSTGRES_SERVER_URL)('CommandsRepository on a real Postgres', () => {
  let db: Database;
  let drop: () => Promise<void>;

  beforeEach(async () => {
    ({ db, drop } = await createServerDatabase(POSTGRES_SERVER_URL!, 20));
    await migrate(db, SCHEMA, MIGRATIONS);
  });

  afterEach(async () => {
    await drop();
  });

  it('queues one scan when many requests for an endpoint race', async () => {
    const commands = new CommandsRepository(db);

    const results = await Promise.all(
      Array.from({ length: 20 }, () => commands.openScanCommand(ENDPOINT)),
    );

    expect(results.filter((result) => !result.alreadyPending)).toHaveLength(1);
    expect(new Set(results.map((result) => result.commandId)).size).toBe(1);
    const { rows } = await db.query<{ commands: number; announced: number; hinted: number }>(
      `SELECT (SELECT count(*)::int FROM commander.commands) AS commands,
              (SELECT count(*)::int FROM commander.outbox
                WHERE routing_key = 'scan.requested') AS announced,
              (SELECT count(*)::int FROM commander.outbox
                WHERE routing_key = 'commands.pending') AS hinted`,
    );
    expect(rows[0]).toEqual({ commands: 1, announced: 1, hinted: 1 });
  });
});
