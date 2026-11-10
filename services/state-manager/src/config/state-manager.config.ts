import { type ConfigType, registerAs } from '@nestjs/config';

/** Runtime settings, read once from the environment. */
export const stateManagerConfig = registerAs('stateManager', () => ({
  port: Number(process.env.PORT ?? 3001),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://window:window@localhost:5432/window',
  rabbitmqUrl: process.env.RABBITMQ_URL ?? 'amqp://localhost:5672',
  /** Time since last contact after which an endpoint that missed its call is inactive. */
  inactiveAfterMs: Number(process.env.INACTIVE_AFTER_MS ?? 24 * 60 * 60 * 1000),
}));

export type StateManagerConfig = ConfigType<typeof stateManagerConfig>;
