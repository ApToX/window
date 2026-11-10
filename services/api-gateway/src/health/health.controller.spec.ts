import { ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MessageBus } from '@window/messaging';
import { HealthController } from './health.controller.js';

describe('HealthController', () => {
  const isConnected = vi.fn();
  let controller: HealthController;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [{ provide: MessageBus, useValue: { isConnected } }],
    }).compile();
    controller = moduleRef.get(HealthController);
  });

  it('reports the service as live without asking the broker', () => {
    isConnected.mockReturnValue(false);

    expect(controller.check()).toEqual({ status: 'ok', service: 'api-gateway' });
  });

  it('is ready while connected to the broker', () => {
    isConnected.mockReturnValue(true);

    expect(controller.ready()).toEqual({
      status: 'ok',
      service: 'api-gateway',
      broker: 'connected',
    });
  });

  it('is not ready while the broker is unreachable', () => {
    isConnected.mockReturnValue(false);

    expect(() => controller.ready()).toThrow(ServiceUnavailableException);
  });
});
