import { Controller, Get, Inject } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
  type HealthCheckResult,
} from '@nestjs/terminus';
import type { Database } from '@window/database';
import { MessageBus } from '@window/messaging';
import { DATABASE } from '../database/database.constants.js';

@Controller('health')
export class HealthController {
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
    return this.health.check([
      async () => {
        const database = this.indicators.check('database');
        try {
          await this.db.query('SELECT 1');
          return database.up();
        } catch (error) {
          return database.down({ message: (error as Error).message });
        }
      },
      () => {
        const rabbitmq = this.indicators.check('rabbitmq');
        return this.bus.isConnected() ? rabbitmq.up() : rabbitmq.down();
      },
    ]);
  }
}
