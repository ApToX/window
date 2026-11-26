import { type ConfigType, registerAs } from '@nestjs/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  DATABASE_URL: z.string().min(1).default('postgres://window:window@localhost:5432/window'),
  RABBITMQ_URL: z.string().min(1).default('amqp://localhost:5672'),
  INACTIVE_AFTER_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(24 * 60 * 60 * 1000),
});

/** Runtime settings, read once from the environment; an invalid value stops the service at boot. */
export const stateManagerConfig = registerAs('stateManager', () => {
  const env = envSchema.parse(process.env);
  return {
    port: env.PORT,
    databaseUrl: env.DATABASE_URL,
    rabbitmqUrl: env.RABBITMQ_URL,
    /** Time since last seen (`last_seen_at`) after which an overdue endpoint is inactive. */
    inactiveAfterMs: env.INACTIVE_AFTER_MS,
  };
});

export type StateManagerConfig = ConfigType<typeof stateManagerConfig>;
