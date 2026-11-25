import { setTimeout as delay } from 'node:timers/promises';
import { Test } from '@nestjs/testing';
import { OutboxRelay } from '@window/database';
import { MessageBus } from '@window/messaging';
import { AppModule } from '../src/app.module.js';
import { DATABASE } from '../src/database/database.constants.js';

describe('shutdown order', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('stops the relay before closing the bus, and the bus before the database', async () => {
    const events: string[] = [];
    // The endpoint server listens on bootstrap; keep it off the default port.
    vi.stubEnv('TCP_PORT', String(40_000 + Math.floor(Math.random() * 20_000)));
    // The real MessageBus and OutboxRelay providers, so their real dependencies order the
    // teardown; only connecting and relaying are stubbed.
    vi.spyOn(MessageBus.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(MessageBus.prototype, 'onModuleDestroy').mockImplementation(async () => {
      events.push('bus.close');
    });
    vi.spyOn(OutboxRelay.prototype, 'start').mockReturnValue(undefined);
    vi.spyOn(OutboxRelay.prototype, 'onModuleDestroy').mockImplementation(async () => {
      events.push('relay.stop:begin');
      await delay(20);
      events.push('relay.stop:end');
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATABASE)
      .useValue({
        query: vi.fn(),
        transaction: vi.fn(),
        onModuleDestroy: async () => {
          events.push('db.close');
        },
      })
      .compile();
    const app = moduleRef.createNestApplication({ logger: false });
    await app.init();

    await app.close();

    expect(events).toEqual(['relay.stop:begin', 'relay.stop:end', 'bus.close', 'db.close']);
  });
});
