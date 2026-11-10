import { randomUUID } from 'node:crypto';
import { assertIdentifier, type Database, type Queryable } from './database.js';
import type { Migration } from './migrate.js';

/** Creates `<schema>.outbox`; include it in the service's migrations. */
export function outboxMigration(schema: string): Migration {
  assertIdentifier(schema);
  return {
    id: '000-outbox',
    sql: `
      CREATE TABLE ${schema}.outbox (
        id bigserial PRIMARY KEY,
        message_id uuid NOT NULL,
        routing_key text NOT NULL,
        payload jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        published_at timestamptz
      );
      CREATE INDEX outbox_unpublished_idx ON ${schema}.outbox (id) WHERE published_at IS NULL;
    `,
  };
}

/**
 * Records a message to publish, inside the caller's transaction.
 * It reaches RabbitMQ only if the transaction commits, and then at least once.
 */
export async function enqueue(
  tx: Queryable,
  schema: string,
  routingKey: string,
  payload: unknown,
  messageId: string = randomUUID(),
): Promise<void> {
  await tx.query(
    `INSERT INTO ${assertIdentifier(schema)}.outbox (message_id, routing_key, payload)
     VALUES ($1, $2, $3)`,
    [messageId, routingKey, JSON.stringify(payload)],
  );
}

/** Publishes one message and resolves once the broker confirmed it. */
export type Publish = (routingKey: string, payload: unknown, messageId: string) => Promise<void>;

export interface OutboxRelayOptions {
  /** Poll interval; `nudge()` publishes sooner after a commit. */
  intervalMs?: number;
  batchSize?: number;
  /** How long published rows are kept for troubleshooting before they are deleted. */
  retentionMs?: number;
  logger?: { warn(message: string): void };
}

interface OutboxRow {
  id: string;
  message_id: string;
  routing_key: string;
  payload: unknown;
}

/**
 * Moves committed outbox rows to RabbitMQ.
 *
 * Rows are claimed with `FOR UPDATE SKIP LOCKED`, so several instances can relay side by side
 * without publishing the same row concurrently. A crash after publishing but before marking the
 * row republishes it, which is why every consumer is idempotent.
 */
export class OutboxRelay {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private rerun = false;
  private lastPurge = 0;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly retentionMs: number;

  constructor(
    private readonly db: Database,
    private readonly schema: string,
    private readonly publish: Publish,
    private readonly options: OutboxRelayOptions = {},
  ) {
    assertIdentifier(schema);
    this.intervalMs = options.intervalMs ?? 1_000;
    this.batchSize = options.batchSize ?? 100;
    this.retentionMs = options.retentionMs ?? 24 * 60 * 60 * 1000;
  }

  start(): void {
    this.timer ??= setInterval(() => this.nudge(), this.intervalMs);
  }

  /** Asks for a relay pass now; passes never overlap within one instance. */
  nudge(): void {
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = this.drain()
      .catch((error: unknown) => this.options.logger?.warn(`Outbox relay failed: ${String(error)}`))
      .finally(() => {
        this.running = undefined;
        if (this.rerun) {
          this.rerun = false;
          this.nudge();
        }
      });
  }

  /** Publishes until the outbox is empty. */
  async drain(): Promise<void> {
    while ((await this.relayBatch()) === this.batchSize) {
      // Keep going while full batches come back.
    }
    await this.purge();
  }

  /** Publishes one batch and returns how many rows it published. */
  async relayBatch(): Promise<number> {
    let failure: unknown;

    const count = await this.db.transaction(async (tx) => {
      const { rows } = await tx.query<OutboxRow>(
        `SELECT id::text AS id, message_id, routing_key, payload
           FROM ${this.schema}.outbox
          WHERE published_at IS NULL
          ORDER BY id
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [this.batchSize],
      );

      const published: string[] = [];
      for (const row of rows) {
        try {
          await this.publish(row.routing_key, row.payload, row.message_id);
        } catch (error) {
          failure = error;
          break;
        }
        published.push(row.id);
      }

      // Commits what made it even when a later publish failed; the rest is retried next pass.
      if (published.length > 0) {
        await tx.query(
          `UPDATE ${this.schema}.outbox SET published_at = now() WHERE id = ANY($1::bigint[])`,
          [published],
        );
      }
      return published.length;
    });

    if (failure) {
      throw failure;
    }
    return count;
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  private async purge(): Promise<void> {
    if (Date.now() - this.lastPurge < this.retentionMs / 24) {
      return;
    }
    this.lastPurge = Date.now();
    await this.db.query(
      `DELETE FROM ${this.schema}.outbox
        WHERE published_at < now() - ($1::bigint * interval '1 millisecond')`,
      [this.retentionMs],
    );
  }
}
