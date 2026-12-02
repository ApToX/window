import { type ConfigType, registerAs } from '@nestjs/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3002),
  DATABASE_URL: z.string().min(1).default('postgres://window:window@localhost:5432/window'),
  RABBITMQ_URL: z.string().min(1).default('amqp://localhost:5672'),
  HASH_REFRESH_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
});

/** Runtime settings, read once from the environment; an invalid value stops the service at boot. */
export const hashAnalyzerConfig = registerAs('hashAnalyzer', () => {
  const env = envSchema.parse(process.env);
  return {
    port: env.PORT,
    databaseUrl: env.DATABASE_URL,
    rabbitmqUrl: env.RABBITMQ_URL,
    /** Fallback reload of the cached list, in case a `hashes.updated` broadcast was missed. */
    refreshIntervalMs: env.HASH_REFRESH_INTERVAL_MS,
  };
});

export type HashAnalyzerConfig = ConfigType<typeof hashAnalyzerConfig>;
