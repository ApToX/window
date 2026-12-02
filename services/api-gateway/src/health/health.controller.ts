import { Controller, Get } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
  type HealthCheckResult,
  type HealthIndicatorResult,
} from '@nestjs/terminus';
import { MessageBus } from '@window/messaging';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    private readonly bus: MessageBus,
  ) {}

  /** Liveness: the process serves HTTP. No dependency is checked, so an outage never restarts it. */
  @Get('live')
  @HealthCheck()
  live(): Promise<HealthCheckResult> {
    return this.health.check([]);
  }

  /**
   * Readiness: 503 while RabbitMQ is unreachable, because every report would be answered 503.
   * Upstream services are not checked: reports need only the broker, and a down upstream already
   * fails just its own proxied reads with 502.
   */
  @Get('ready')
  @HealthCheck()
  ready(): Promise<HealthCheckResult> {
    return this.health.check([() => this.checkRabbitmq()]);
  }

  private checkRabbitmq(): HealthIndicatorResult {
    const rabbitmq = this.indicators.check('rabbitmq');
    if (this.bus.isConnected()) {
      return rabbitmq.up();
    }
    return rabbitmq.down();
  }
}
