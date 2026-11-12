import { type ConfigType, registerAs } from '@nestjs/config';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);
const ms = z.coerce.number().int().positive();
const text = z.string().min(1);

const envSchema = z.object({
  PORT: port.default(3000),
  RABBITMQ_URL: text.default('amqp://localhost:5672'),
  STATE_MANAGER_URL: text.default('http://localhost:3001'),
  HASH_ANALYZER_URL: text.default('http://localhost:3002'),
  TCP_COMMANDER_URL: text.default('http://localhost:3003'),
  WEB_ORIGIN: text.default('http://localhost:5173'),
  PUBLISH_TIMEOUT_MS: ms.default(5_000),
  UPSTREAM_TIMEOUT_MS: ms.default(10_000),
});

/** Runtime settings, read once from the environment; an invalid value stops the service at boot. */
export const gatewayConfig = registerAs('gateway', () => {
  const env = envSchema.parse(process.env);
  return {
    port: env.PORT,
    rabbitmqUrl: env.RABBITMQ_URL,
    /** Internal base URL of state-manager's read API. */
    stateManagerUrl: env.STATE_MANAGER_URL,
    /** Internal base URL of hash-analyzer's list API. */
    hashAnalyzerUrl: env.HASH_ANALYZER_URL,
    /** Internal base URL of tcp-commander, which queues scan commands. */
    tcpCommanderUrl: env.TCP_COMMANDER_URL,
    webOrigin: env.WEB_ORIGIN,
    /** How long a request waits for the broker to confirm before answering 503. */
    publishTimeoutMs: env.PUBLISH_TIMEOUT_MS,
    /** How long a UI read waits for the upstream service before answering 502. */
    upstreamTimeoutMs: env.UPSTREAM_TIMEOUT_MS,
  };
});

export type GatewayConfig = ConfigType<typeof gatewayConfig>;
