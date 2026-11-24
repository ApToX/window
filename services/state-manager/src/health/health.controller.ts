import { Controller, Get, Inject } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
  type HealthCheckResult,
  type HealthIndicatorResult,
} from '@nestjs/terminus';
import type { Database } from '@window/database';
import { MessageBus } from '@window/messaging';
import { DATABASE } from '../database/database.constants.js';

/** A stuck pool must answer "not ready" before the orchestrator's probe gives up on us. */
const DATABASE_CHECK_TIMEOUT_MS = 2_000;

@Controller('health')
export class HealthController {
  private runningCheck: Promise<unknown> | undefined;

  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    private readonly bus: MessageBus,
    @Inject(DATABASE) private readonly db: Database,
  ) {}

  /** Liveness: the process serves HTTP. No dependency is checked, so an outage never restarts it. */
  @Get('live')
  @HealthCheck()
  live(): Promise<HealthCheckResult> {
    return this.health.check([]);
  }

  /** Readiness: 503 while Postgres or RabbitMQ is unreachable. */
  @Get('ready')
  @HealthCheck()
  ready(): Promise<HealthCheckResult> {
    return this.health.check([() => this.checkDatabase(), () => this.checkRabbitmq()]);
  }

  private async checkDatabase(): Promise<HealthIndicatorResult> {
    const database = this.indicators.check('database');
    // A timed-out check still waits on the pool, so later probes share it instead of piling up.
    const check = (this.runningCheck ??= this.db
      .query('SELECT 1')
      .finally(() => (this.runningCheck = undefined)));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`SELECT 1 timed out after ${DATABASE_CHECK_TIMEOUT_MS} ms`)),
        DATABASE_CHECK_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([check, timeout]);
      return database.up();
    } catch (error) {
      return database.down({ message: (error as Error).message });
    } finally {
      clearTimeout(timer);
    }
  }

  private checkRabbitmq(): HealthIndicatorResult {
    const rabbitmq = this.indicators.check('rabbitmq');
    if (this.bus.isConnected()) {
      return rabbitmq.up();
    }
    return rabbitmq.down();
  }
}
