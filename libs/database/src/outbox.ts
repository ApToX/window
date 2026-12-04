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
  assertIdentifier(schema);
  // undefined, a function or a symbol stringify to undefined, which would fail as a NOT NULL error.
  const json = JSON.stringify(payload) as string | undefined;
  if (json === undefined) {
    throw new TypeError(`Outbox payload for ${routingKey} is not JSON-serializable`);
  }
  await tx.query(
    `INSERT INTO ${schema}.outbox (message_id, routing_key, payload) VALUES ($1, $2, $3)`,
    [messageId, routingKey, json],
  );
}

/**
 * Publishes one message and resolves once the broker confirmed it. It must settle: the relay
 * holds the batch's row locks and a connection until it does, and gives up after
 * `publishTimeoutMs`.
 */
export type Publish = (routingKey: string, payload: unknown, messageId: string) => Promise<void>;

export interface OutboxRelayOptions {
  /** Poll interval; `nudge()` publishes sooner after a commit. */
  intervalMs?: number;
  batchSize?: number;
  /** How long published rows are kept for troubleshooting before they are deleted. */
  retentionMs?: number;
  // A backstop for a `Publish` without its own timeout; keep it above that timeout if it has one.
  publishTimeoutMs?: number;
  logger?: { warn(message: string): void };
}

interface OutboxRow {
  id: string;
  message_id: string;
  routing_key: string;
  payload: unknown;
}

/** Published rows are purged at most this many times per retention period. */
const PURGES_PER_RETENTION_PERIOD = 24;

const PURGE_CHUNK_BATCHES = 10;

// Bounded so purging a backlog does not hold up publishing.
const PURGE_CHUNKS_PER_PASS = 10;

/**
 * Moves committed outbox rows to RabbitMQ.
 *
 * Rows are claimed with `FOR UPDATE SKIP LOCKED`, so several instances can relay side by side
 * without publishing the same row concurrently. A crash after publishing but before marking the
 * row republishes it, which is why every consumer is idempotent.
 *
 * A batch is published in id order, but a row whose confirm fails is retried after later rows
 * were already delivered, so consumers must not rely on message order.
 */
export class OutboxRelay {
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly retentionMs: number;
  private readonly publishTimeoutMs: number;
  private pollTimer?: NodeJS.Timeout;
  private runningPass?: Promise<void>;
  private anotherPassRequested = false;
  private stopping = false;
  private lastPurgeAt = 0;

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
    this.publishTimeoutMs = options.publishTimeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.publishTimeoutMs) || this.publishTimeoutMs < 1) {
      throw new RangeError(
        `publishTimeoutMs must be a positive integer, got ${this.publishTimeoutMs}`,
      );
    }
  }

  start(): void {
    if (this.pollTimer) {
      return;
    }
    this.stopping = false;
    this.pollTimer = setInterval(() => this.nudge(), this.intervalMs);
  }

  /** Rows committed after this stay in the outbox for another instance, or the next `start()`. */
  async stop(): Promise<void> {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.stopping = true;
    // No new pass can start while stopping, so the running one is the last.
    await this.runningPass;
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  /**
   * Asks for a relay pass now. Passes never overlap within one instance: a nudge during a pass
   * schedules exactly one more pass after it, so rows committed meanwhile are not left waiting.
   */
  nudge(): void {
    if (this.stopping) {
      return;
    }
    if (this.runningPass) {
      this.anotherPassRequested = true;
      return;
    }
    this.runningPass = this.runPass();
  }

  /** Publishes until the outbox is empty, or until the relay is stopping. */
  async drain(): Promise<void> {
    let publishedCount: number;
    do {
      publishedCount = await this.relayBatch();
    } while (publishedCount === this.batchSize && !this.stopping);

    await this.purgeOldPublishedRows();
  }

  /** Publishes one batch and returns how many rows it published. */
  async relayBatch(): Promise<number> {
    // Thrown only after the transaction commits, so the rows that were confirmed stay marked.
    let publishFailure: { reason: unknown } | undefined;

    const publishedCount = await this.db.transaction(async (tx) => {
      // A bare `ORDER BY id` would sort by the text output column: out of numeric order, and
      // without the partial index, so every claim would scan and sort the whole backlog.
      const claimedResult = await tx.query<OutboxRow>(
        `SELECT id::text AS id, message_id, routing_key, payload
           FROM ${this.schema}.outbox
          WHERE published_at IS NULL
          ORDER BY outbox.id
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [this.batchSize],
      );

      // Every publish goes out before any confirm is awaited: one broker round trip per batch,
      // not one per row. The async callback turns a synchronous throw into a rejection, so it
      // fails only its own row instead of escaping the transaction after earlier rows were sent.
      const publishResults = await Promise.allSettled(
        claimedResult.rows.map(async (row) =>
          this.publishWithTimeout(row.routing_key, row.payload, row.message_id),
        ),
      );

      const publishedIds: string[] = [];
      publishResults.forEach((result, index) => {
        if (result.status === 'fulfilled') {
          publishedIds.push(claimedResult.rows[index].id);
        } else if (!publishFailure) {
          publishFailure = { reason: result.reason };
        }
      });

      // Unconfirmed rows stay unpublished and are retried on the next pass.
      if (publishedIds.length > 0) {
        await tx.query(
          `UPDATE ${this.schema}.outbox SET published_at = now() WHERE id = ANY($1::bigint[])`,
          [publishedIds],
        );
      }
      return publishedIds.length;
    });

    if (publishFailure) {
      throw publishFailure.reason;
    }
    return publishedCount;
  }

  private async runPass(): Promise<void> {
    try {
      await this.drain();
    } catch (error) {
      this.options.logger?.warn(`Outbox relay failed: ${String(error)}`);
    } finally {
      this.runningPass = undefined;
      if (this.anotherPassRequested) {
        this.anotherPassRequested = false;
        this.nudge();
      }
    }
  }

  private async purgeOldPublishedRows(): Promise<void> {
    const purgeIntervalMs = this.retentionMs / PURGES_PER_RETENTION_PERIOD;
    if (Date.now() - this.lastPurgeAt < purgeIntervalMs) {
      return;
    }
    this.lastPurgeAt = Date.now();

    // In chunks, walking the primary key: one DELETE of a whole backlog would hold its locks and
    // bloat WAL in one go, and restarting each chunk from the table's start would rescan the rows
    // earlier chunks deleted.
    const chunkSize = this.batchSize * PURGE_CHUNK_BATCHES;
    let afterId = '0';
    for (let chunk = 0; chunk < PURGE_CHUNKS_PER_PASS; chunk += 1) {
      const result = await this.db.query<{ count: number; last_id: string | null }>(
        `WITH purged AS (
           DELETE FROM ${this.schema}.outbox
            WHERE id IN (SELECT id FROM ${this.schema}.outbox
                          WHERE id > $3::bigint
                            AND published_at < now() - ($1::bigint * interval '1 millisecond')
                          ORDER BY id
                          LIMIT $2)
           RETURNING id)
         SELECT count(*)::int AS count, max(id)::text AS last_id FROM purged`,
        [this.retentionMs, chunkSize, afterId],
      );
      if (result.rows[0].count < chunkSize) {
        return;
      }
      afterId = result.rows[0].last_id ?? afterId;
    }
    // More may be left, so the next pass purges again.
    this.lastPurgeAt = 0;
  }

  private async publishWithTimeout(
    routingKey: string,
    payload: unknown,
    messageId: string,
  ): Promise<void> {
    const timeoutMs = this.publishTimeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Publish of ${routingKey} not confirmed within ${timeoutMs} ms`)),
        timeoutMs,
      );
    });
    try {
      await Promise.race([this.publish(routingKey, payload, messageId), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
