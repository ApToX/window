import { type ConfigType, registerAs } from '@nestjs/config';

/** Runtime settings, read once from the environment. */
export const hashAnalyzerConfig = registerAs('hashAnalyzer', () => ({
  port: Number(process.env.PORT ?? 3002),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://window:window@localhost:5432/window',
  rabbitmqUrl: process.env.RABBITMQ_URL ?? 'amqp://localhost:5672',
  /** Fallback reload of the cached list, in case a `hashes.updated` broadcast was missed. */
  refreshIntervalMs: Number(process.env.HASH_REFRESH_INTERVAL_MS ?? 30_000),
}));

export type HashAnalyzerConfig = ConfigType<typeof hashAnalyzerConfig>;
