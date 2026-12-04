import { Controller, Get, Inject } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
  type HealthCheckResult,
  type HealthIndicatorResult,
} from '@nestjs/terminus';
import { createDatabasePing, type Database } from '@window/database';
import { MessageBus } from '@window/messaging';
import { DATABASE } from '../database/database.constants.js';

@Controller('health')
export class HealthController {
  private readonly pingDatabase: () => Promise<void>;

  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    private readonly bus: MessageBus,
    @Inject(DATABASE) db: Database,
  ) {
    this.pingDatabase = createDatabasePing(db);
  }

  /** Liveness: the process serves HTTP. No dependency is checked, so an outage never restarts it. */
  @Get('live')
  @HealthCheck()
  live(): Promise<HealthCheckResult> {
    return this.health.check([]);
  }

  /** Readiness: 503 while Postgres or RabbitMQ is unreachable or the consumer channel is closed. */
  @Get('ready')
  @HealthCheck()
  ready(): Promise<HealthCheckResult> {
    return this.health.check([() => this.checkDatabase(), () => this.checkRabbitmq()]);
  }

  private async checkDatabase(): Promise<HealthIndicatorResult> {
    const database = this.indicators.check('database');
    try {
      await this.pingDatabase();
      return database.up();
    } catch (error) {
      return database.down({ message: (error as Error).message });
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
