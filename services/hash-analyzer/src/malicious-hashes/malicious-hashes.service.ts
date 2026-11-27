import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type MaliciousHash, type Page, ROUTING_KEY } from '@window/contracts';
import type { Database } from '@window/database';
import { MessageBus } from '@window/messaging';
import { hashAnalyzerConfig, type HashAnalyzerConfig } from '../config/hash-analyzer.config.js';
import { DATABASE } from '../database/database.constants.js';

export const RELOAD_BATCH_SIZE = 10_000;

interface LocalChange {
  seq: number;
  hash: string;
  listed: boolean;
}

interface MaliciousHashRow {
  hash: string;
  description: string | null;
  created_at: Date;
}

/** Past the last page the one row has only `total`; the entry columns are null. */
interface PageRow {
  total: number;
  hash: string | null;
  description: string | null;
  created_at: Date | null;
}

/**
 * The dynamic known-malicious list.
 *
 * Postgres is the source of truth; each instance keeps the whole list in a Set so a verdict is
 * an in-memory lookup. An instance applies its own changes to the Set as soon as they commit. The
 * Set is reloaded when any instance changes the list (`hashes.updated` broadcast) and on a timer,
 * in case a broadcast was missed. Every reload goes through `reloadCache()`, which never runs two
 * reads at once.
 */
@Injectable()
export class MaliciousHashesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaliciousHashesService.name);
  private cachedHashes = new Set<string>();
  private refreshTimer?: NodeJS.Timeout;
  private runningReload?: Promise<void>;
  private queuedReload?: Promise<void>;
  private localChanges: LocalChange[] = [];
  private lastChangeSeq = 0;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(hashAnalyzerConfig.KEY) private readonly config: HashAnalyzerConfig,
    private readonly bus: MessageBus,
  ) {}

  /** Fills the cache before the bus starts consuming, then keeps it in sync. */
  async onModuleInit(): Promise<void> {
    await this.reloadCache();
    this.startRefreshTimer();
    this.bus.onBroadcast(ROUTING_KEY.HashesUpdated, () => this.reloadCache());
  }

  onModuleDestroy(): void {
    clearInterval(this.refreshTimer);
  }

  /** Returns the subset of the incoming hashes which are known to be malicious. */
  filterMalicious(hashes: string[]): string[] {
    return hashes.filter((hash) => this.cachedHashes.has(hash.toLowerCase()));
  }

  async listMaliciousHashes(page: number, pageSize: number): Promise<Page<MaliciousHash>> {
    const offset = (page - 1) * pageSize;

    // One statement, so the page and its total come from the same snapshot.
    const pageResult = await this.db.query<PageRow>(
      `SELECT counted.total, entry.hash, entry.description, entry.created_at
         FROM (SELECT count(*)::int AS total FROM intel.malicious_hashes) counted
         LEFT JOIN LATERAL (
           SELECT hash, description, created_at FROM intel.malicious_hashes
            ORDER BY created_at DESC, hash LIMIT $1 OFFSET $2
         ) entry ON true
        ORDER BY entry.created_at DESC, entry.hash`,
      [pageSize, offset],
    );

    return {
      items: pageResult.rows.flatMap(({ hash, description, created_at }) =>
        hash === null || created_at === null
          ? []
          : [this.toMaliciousHash({ hash, description, created_at })],
      ),
      total: pageResult.rows[0]?.total ?? 0,
      page,
      pageSize,
    };
  }

  /**
   * A missing or blank description keeps the stored one, so re-adding a hash never wipes what
   * someone wrote.
   */
  async addMaliciousHash(hash: string, description: string | null = null): Promise<MaliciousHash> {
    const insertResult = await this.db.query<MaliciousHashRow>(
      `INSERT INTO intel.malicious_hashes (hash, description) VALUES ($1, NULLIF($2, ''))
       ON CONFLICT (hash) DO UPDATE
         SET description = COALESCE(EXCLUDED.description, intel.malicious_hashes.description)
       RETURNING hash, description, created_at`,
      [hash.toLowerCase(), description],
    );
    const row = insertResult.rows[0];
    this.applyLocalChange(row.hash, true);
    await this.broadcastChange();
    return this.toMaliciousHash(row);
  }

  /** `hash` is already validated and lowercased by `HashParamPipe`. */
  async removeMaliciousHash(hash: string): Promise<void> {
    const deleteResult = await this.db.query('DELETE FROM intel.malicious_hashes WHERE hash = $1', [
      hash.toLowerCase(),
    ]);
    if (deleteResult.rowCount === 0) {
      throw new NotFoundException(`${hash} is not on the list`);
    }

    this.applyLocalChange(hash.toLowerCase(), false);
    await this.broadcastChange();
  }

  /**
   * Reloads the cache. Resolves once a read that started after this call has been applied, so a
   * caller sees every change committed before its call.
   *
   * At most one read runs and at most one waits behind it ("single-flight"):
   * - reads never overlap, so an older snapshot can never finish last and overwrite a newer one
   *   (which would drop a just-added hash until the next reload);
   * - callers that arrive while a read runs share the one queued read, so a burst of changes
   *   costs two reads per instance, not one each, and only one result set is in memory at a time;
   * - a failed read rejects only its own callers; the queued read still runs.
   */
  reloadCache(): Promise<void> {
    // The queued read has not started yet, so it will still see this caller's change.
    if (this.queuedReload) {
      return this.queuedReload;
    }
    if (!this.runningReload) {
      return this.startReload();
    }
    this.queuedReload = this.reloadAfterRunningOne();
    return this.queuedReload;
  }

  private startRefreshTimer(): void {
    if (this.refreshTimer) {
      return;
    }
    this.refreshTimer = setInterval(() => {
      this.reloadCache().catch((error: unknown) => {
        this.logger.warn(`Refreshing the hash list failed: ${String(error)}`);
      });
    }, this.config.refreshIntervalMs);
  }

  private async reloadAfterRunningOne(): Promise<void> {
    try {
      await this.runningReload;
    } catch {
      // That read's failure belongs to its own callers; this queued read still runs.
    }
    this.queuedReload = undefined;
    return this.startReload();
  }

  private startReload(): Promise<void> {
    const reload = this.readHashesIntoCache().finally(() => {
      if (this.runningReload === reload) {
        this.runningReload = undefined;
      }
    });
    this.runningReload = reload;
    return reload;
  }

  /** Replaces the cache with the current list in one step, so lookups never see a partial list. */
  private async readHashesIntoCache(): Promise<void> {
    const startedAt = performance.now();
    let buildingMs = 0;
    let readAfterSeq = 0;
    const freshHashes = new Set<string>();

    // Parsing and adding a whole 1M-row result at once blocks the event loop (verdicts and HTTP)
    // for about a second; batches let other work run in between. The cursor keeps one snapshot.
    await this.db.transaction(async (tx) => {
      // BEGIN takes no snapshot and DECLARE, the first statement, does, so this precedes it.
      readAfterSeq = this.lastChangeSeq;
      await tx.query('DECLARE hashes NO SCROLL CURSOR FOR SELECT hash FROM intel.malicious_hashes');
      for (;;) {
        const batch = await tx.query<{ hash: string }>(`FETCH ${RELOAD_BATCH_SIZE} FROM hashes`);
        const batchStartedAt = performance.now();
        for (const row of batch.rows) {
          freshHashes.add(row.hash);
        }
        buildingMs += performance.now() - batchStartedAt;
        if (batch.rows.length < RELOAD_BATCH_SIZE) {
          break;
        }
      }
    });
    this.swapInCache(freshHashes, readAfterSeq);

    // The stress tests read this line.
    this.logger.debug(
      `Loaded ${this.cachedHashes.size} hashes (query ${Math.round(performance.now() - startedAt - buildingMs)} ms, ` +
        `building the set ${Math.round(buildingMs)} ms)`,
    );
  }

  /**
   * Changes that committed while the read ran may be missing from its snapshot, so they are
   * re-applied on top, in the order their commits were acknowledged. Older changes committed
   * before the read started, so the snapshot has them (or a later change by another instance).
   */
  private swapInCache(freshHashes: Set<string>, readAfterSeq: number): void {
    this.localChanges = this.localChanges.filter((change) => change.seq > readAfterSeq);
    for (const change of this.localChanges) {
      applyChange(freshHashes, change);
    }
    this.cachedHashes = freshHashes;
  }

  private applyLocalChange(hash: string, listed: boolean): void {
    const change = { seq: ++this.lastChangeSeq, hash, listed };
    this.localChanges.push(change);
    applyChange(this.cachedHashes, change);
  }

  /**
   * The change is already committed, so a failed broadcast must not fail the request: a 500 would
   * make the client retry, and a retried DELETE would then answer a misleading 404.
   */
  private async broadcastChange(): Promise<void> {
    try {
      await this.bus.publish(ROUTING_KEY.HashesUpdated, { changedAt: new Date().toISOString() });
    } catch (error) {
      // Other instances still converge on their next timed refresh.
      this.logger.warn(`Could not broadcast the hash list change: ${String(error)}`);
    }
  }

  private toMaliciousHash(row: MaliciousHashRow): MaliciousHash {
    return {
      hash: row.hash,
      description: row.description,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }
}

function applyChange(hashes: Set<string>, { hash, listed }: LocalChange): void {
  if (listed) {
    hashes.add(hash);
  } else {
    hashes.delete(hash);
  }
}
