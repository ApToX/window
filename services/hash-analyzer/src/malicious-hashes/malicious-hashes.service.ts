import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type MaliciousHash, type Page, ROUTING_KEY } from '@window/contracts';
import type { Database } from '@window/database';
import { MessageBus } from '@window/messaging';
import { hashAnalyzerConfig, type HashAnalyzerConfig } from '../config/hash-analyzer.config.js';
import { DATABASE } from '../database/database.constants.js';

interface HashRow {
  hash: string;
  description: string | null;
  created_at: Date;
}

/**
 * The dynamic known-malicious list.
 *
 * Postgres is the source of truth; each instance keeps the whole list in a Set so a verdict is
 * an in-memory lookup. The Set is reloaded when any instance changes the list (`hashes.updated`
 * broadcast) and on a timer, in case a broadcast was missed. Every reload goes through `load()`,
 * which never runs two reads at once.
 */
@Injectable()
export class MaliciousHashesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaliciousHashesService.name);
  private known = new Set<string>();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private queued?: Promise<void>;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(hashAnalyzerConfig.KEY) private readonly config: HashAnalyzerConfig,
    private readonly bus: MessageBus,
  ) {}

  /** Fills the cache before the bus starts consuming, then keeps it in sync. */
  async onModuleInit(): Promise<void> {
    await this.load();
    this.startRefreshing();
    this.bus.onBroadcast(ROUTING_KEY.HashesUpdated, () => this.load());
  }

  /**
   * Reloads the cache. Resolves once a read that started after this call has been applied, so a
   * caller that just committed a change sees it.
   *
   * At most one read runs and at most one waits behind it ("single-flight"):
   * - reads never overlap, so an older snapshot can never finish last and overwrite a newer one
   *   (which would drop a just-added hash until the next reload);
   * - callers that arrive while a read runs share the one queued read, so a burst of changes
   *   costs two reads per instance, not one each, and only one result set is in memory at a time;
   * - a failed read rejects only its own callers; the queued read still runs.
   */
  load(): Promise<void> {
    if (this.queued) {
      return this.queued; // has not started yet, so it will still see this caller's change
    }
    if (!this.running) {
      return this.startRead();
    }
    this.queued = this.running
      .catch(() => undefined)
      .then(() => {
        this.queued = undefined;
        return this.startRead();
      });
    return this.queued;
  }

  private startRead(): Promise<void> {
    const read = this.read().finally(() => {
      if (this.running === read) {
        this.running = undefined;
      }
    });
    this.running = read;
    return read;
  }

  /** Replaces the cache with the current list in one step, so lookups never see a partial list. */
  private async read(): Promise<void> {
    const started = performance.now();
    const { rows } = await this.db.query<{ hash: string }>(
      'SELECT hash FROM intel.malicious_hashes',
    );
    const queried = performance.now();
    this.known = new Set(rows.map((row) => row.hash));
    // Building the Set is synchronous: verdicts and HTTP wait for it. The stress tests read this line.
    this.logger.debug(
      `Loaded ${this.known.size} hashes (query ${Math.round(queried - started)} ms, ` +
        `building the set ${Math.round(performance.now() - queried)} ms)`,
    );
  }

  startRefreshing(): void {
    this.timer ??= setInterval(() => {
      this.load().catch((error: unknown) =>
        this.logger.warn(`Refreshing the hash list failed: ${String(error)}`),
      );
    }, this.config.refreshIntervalMs);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** Returns the subset of the incoming hashes which are known to be malicious. */
  filterMalicious(hashes: string[]): string[] {
    return hashes.filter((hash) => this.known.has(hash.toLowerCase()));
  }

  async list(page: number, pageSize: number): Promise<Page<MaliciousHash>> {
    const [{ rows }, count] = await Promise.all([
      this.db.query<HashRow>(
        `SELECT hash, description, created_at FROM intel.malicious_hashes
          ORDER BY created_at DESC, hash LIMIT $1 OFFSET $2`,
        [pageSize, (page - 1) * pageSize],
      ),
      this.db.query<{ total: number }>('SELECT count(*)::int AS total FROM intel.malicious_hashes'),
    ]);

    return {
      items: rows.map((row) => ({
        hash: row.hash,
        description: row.description,
        createdAt: new Date(row.created_at).toISOString(),
      })),
      total: count.rows[0]?.total ?? 0,
      page,
      pageSize,
    };
  }

  /** Adds a hash, or updates its description when it is already listed. */
  async add(hash: string, description: string | null = null): Promise<MaliciousHash> {
    const { rows } = await this.db.query<HashRow>(
      `INSERT INTO intel.malicious_hashes (hash, description) VALUES ($1, $2)
       ON CONFLICT (hash) DO UPDATE SET description = EXCLUDED.description
       RETURNING hash, description, created_at`,
      [hash.toLowerCase(), description],
    );
    await this.changed();

    const [row] = rows;
    return {
      hash: row.hash,
      description: row.description,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  /** Returns false when the hash was not listed. */
  async remove(hash: string): Promise<boolean> {
    const { rowCount } = await this.db.query('DELETE FROM intel.malicious_hashes WHERE hash = $1', [
      hash.toLowerCase(),
    ]);
    if (rowCount > 0) {
      await this.changed();
    }
    return rowCount > 0;
  }

  private async changed(): Promise<void> {
    await this.load();
    try {
      await this.bus.publish(ROUTING_KEY.HashesUpdated, { changedAt: new Date().toISOString() });
    } catch (error) {
      // Other instances still converge on their next timed refresh.
      this.logger.warn(`Could not broadcast the hash list change: ${String(error)}`);
    }
  }
}
