import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { MessageBus } from '@window/messaging';

interface Health {
  status: 'ok' | 'unavailable';
  service: string;
  broker?: 'connected' | 'disconnected';
}

@Controller('health')
export class HealthController {
  constructor(private readonly bus: MessageBus) {}

  /** Liveness: the process is up and serving HTTP. */
  @Get()
  check(): Health {
    return { status: 'ok', service: 'api-gateway' };
  }

  /**
   * Readiness: 503 while RabbitMQ is unreachable, because every report would be answered 503.
   * A load balancer should send traffic only to ready instances.
   */
  @Get('ready')
  ready(): Health {
    if (!this.bus.isConnected()) {
      throw new ServiceUnavailableException({
        status: 'unavailable',
        service: 'api-gateway',
        broker: 'disconnected',
      } satisfies Health);
    }
    return { status: 'ok', service: 'api-gateway', broker: 'connected' };
  }
}
