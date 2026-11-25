import { setTimeout as delay } from 'node:timers/promises';
import { Test } from '@nestjs/testing';
import { OutboxRelay } from '@window/database';
import { MessageBus } from '@window/messaging';
import { AppModule } from '../src/app.module.js';
import { tcpCommanderConfig } from '../src/config/tcp-commander.config.js';
import { DATABASE } from '../src/database/database.constants.js';

describe('shutdown order', () => {
  it('stops the relay before closing the bus, and the bus before the database', async () => {
    const events: string[] = [];
    // The endpoint server listens on bootstrap; keep it off the default port.
    vi.stubEnv('TCP_PORT', String(40_000 + Math.floor(Math.random() * 20_000)));
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATABASE)
      .useValue({
        query: vi.fn(),
        transaction: vi.fn(),
        onModuleDestroy: async () => {
          events.push('db.close');
        },
      })
      // Same dependencies as the real factories: Nest orders teardown by them.
      .overrideProvider(MessageBus)
      .useFactory({
        inject: [tcpCommanderConfig.KEY],
        factory: () => ({
          on: vi.fn(),
          start: vi.fn(),
          isConnected: () => true,
          onModuleDestroy: async () => {
            events.push('bus.close');
          },
        }),
      })
      .overrideProvider(OutboxRelay)
      .useFactory({
        inject: [DATABASE, MessageBus],
        factory: () => ({
          start: vi.fn(),
          nudge: vi.fn(),
          onModuleDestroy: async () => {
            events.push('relay.stop:begin');
            await delay(20);
            events.push('relay.stop:end');
          },
        }),
      })
      .compile();
    const app = moduleRef.createNestApplication({ logger: false });
    await app.init();

    await app.close();

    vi.unstubAllEnvs();
    expect(events).toEqual(['relay.stop:begin', 'relay.stop:end', 'bus.close', 'db.close']);
  });
});
