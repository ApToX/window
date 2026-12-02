import { CommunicationType, type ScanReceivedEvent } from '@window/contracts';
import { type Database, migrate } from '@window/database';
import { createInProcessDatabase } from '@window/database/testing';
import type { StateManagerConfig } from '../src/config/state-manager.config.js';
import { MIGRATIONS, SCHEMA } from '../src/database/migrations.js';

export const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
export const MALWARE = '44d88612fea8a8f36de82e1278abb02f';
export const BENIGN = 'd41d8cd98f00b204e9800998ecf8427e';

export const config: StateManagerConfig = {
  port: 0,
  databaseUrl: '',
  rabbitmqUrl: '',
  inactiveAfterMs: 24 * 60 * 60 * 1000,
};

/** A migrated, in-process Postgres for one test. */
export async function migratedDatabase(): Promise<Database> {
  const db = await createInProcessDatabase();
  await migrate(db, SCHEMA, MIGRATIONS);
  return db;
}

let scanCounter = 0;

export function scanEvent(overrides: Partial<ScanReceivedEvent> = {}): ScanReceivedEvent {
  scanCounter += 1;
  return {
    scanId: `00000000-0000-4000-8000-${String(scanCounter).padStart(12, '0')}`,
    endpointUuid: ENDPOINT,
    hashes: [MALWARE, BENIGN],
    nextExpectedAt: '2026-11-02T10:05:00.000Z',
    communicationType: CommunicationType.Rest,
    receivedAt: '2026-11-02T10:00:00.000Z',
    ...overrides,
  };
}

export async function outbox(
  db: Database,
): Promise<{ routing_key: string; payload: Record<string, unknown> }[]> {
  const { rows } = await db.query<{ routing_key: string; payload: Record<string, unknown> }>(
    'SELECT routing_key, payload FROM state.outbox ORDER BY id',
  );
  return rows;
}
