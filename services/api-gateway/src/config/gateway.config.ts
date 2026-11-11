import { type ConfigType, registerAs } from '@nestjs/config';

/** Runtime settings, read once from the environment. */
export const gatewayConfig = registerAs('gateway', () => ({
  port: Number(process.env.PORT ?? 3000),
  rabbitmqUrl: process.env.RABBITMQ_URL ?? 'amqp://localhost:5672',
  /** Internal base URL of state-manager's read API. */
  stateManagerUrl: process.env.STATE_MANAGER_URL ?? 'http://localhost:3001',
  /** Internal base URL of hash-analyzer's list API. */
  hashAnalyzerUrl: process.env.HASH_ANALYZER_URL ?? 'http://localhost:3002',
  /** Internal base URL of tcp-commander, which queues scan commands. */
  tcpCommanderUrl: process.env.TCP_COMMANDER_URL ?? 'http://localhost:3003',
  webOrigin: process.env.WEB_ORIGIN ?? 'http://localhost:5173',
  /** How long a request waits for the broker to confirm before answering 503. */
  publishTimeoutMs: Number(process.env.PUBLISH_TIMEOUT_MS ?? 5_000),
  /** How long a UI read waits for the upstream service before answering 502. */
  upstreamTimeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS ?? 10_000),
}));

export type GatewayConfig = ConfigType<typeof gatewayConfig>;
